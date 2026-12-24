// Customer screens: Dashboard, Deposit, Withdraw, Transfer (+ overdraft warning / error
// modals), Open Savings, Receipt, History.

import { api, session } from './api.js';
import {
  h, field, money, bigMoney, dateTime, dayStart, dayEnd, formatAccountNumber, shortId, TYPE_LABELS, FAILURE_TEXT,
  showBanner, showError, clearBanners, openModal, statusBadge, copyButton,
} from './ui.js';
import { icon, TYPE_ICONS, cardFacets } from './icons.js';
import { balanceChart, insightBars } from './charts.js';
import { usePayLink } from './pay-link.js';
import { balanceSeries, monthSummary, cents } from './insights.js';

const SAVINGS_MIN = 100; // B_min, SR-2.3
// Demo names only: no real bank is contacted. Same list as server/rules.js.
const OTHER_BANKS = ['Alpha Demo Bank', 'Beta Demo Bank', 'Gamma Demo Bank', 'Epsilon Demo Bank'];
const withBank = (number, bank) => (bank ? `${bank}, ${formatAccountNumber(number)}` : formatAccountNumber(number));
let lastReceipt = null;  // shown on #/receipt after a money movement

const typeName = (a) => (a.type === 'CURRENT' ? 'Current' : 'Savings');
const accountLabel = (a) => `${typeName(a)} ${formatAccountNumber(a.accountNumber)}`;
const accountOption = (a) => h('option', { value: a.accountId }, `${accountLabel(a)}, ${money(a.balance)}`);
const ignoreExpired = (err) => { if (err.code !== 'ERR_SESSION_EXPIRED') showError(err); };

// One Idempotency-Key per confirmed movement. If the answer never arrived, the same
// movement keeps its key, so trying again cannot move the money twice.
let unanswered = null;
function keyFor(details) {
  const signature = JSON.stringify(details);
  if (!unanswered || unanswered.signature !== signature) unanswered = { signature, key: crypto.randomUUID() };
  return unanswered.key;
}
function settle(err) {
  if (!err || (err.status >= 400 && err.status < 500)) unanswered = null;
}

function parseAmount(input) {
  const value = input.value.trim().replace(/,/g, '');
  return /^\d{1,12}(\.\d{1,2})?$/.test(value) && Number(value) > 0 ? value : null;
}
const AMOUNT_ERROR = 'Enter an amount greater than $0.00 with at most 2 decimals.';

function amountInput() {
  return h('input', { type: 'text', inputmode: 'decimal', class: 'input input-money', placeholder: '0.00', autocomplete: 'off' });
}

// Buttons that fill in a common amount.
function quickAmounts(input, amounts) {
  return h('div', { class: 'chips', role: 'group', 'aria-label': 'Quick amounts' }, amounts.map((n) =>
    h('button', { type: 'button', class: 'chip', onclick: () => { input.value = n.toFixed(2); input.dispatchEvent(new Event('input')); } }, `$${n}`)));
}

function pageHeader(title, subtitle, iconName = null) {
  return h('header', { class: 'page-header' },
    iconName ? h('span', { class: 'icon-tile' }, icon(iconName, 24)) : null,
    h('div', {},
      h('h1', { id: 'page-title', tabindex: '-1' }, title),
      subtitle ? h('p', { class: 'muted' }, subtitle) : null));
}

// The server sends the status of this moment with the accounts, not the one from the login.
const isFrozen = (accounts) => accounts.some((a) => a.frozen);
function frozenBanner(accounts) {
  if (isFrozen(accounts)) {
    return h('div', { class: 'banner banner-warning', role: 'status' },
      h('span', { class: 'banner-icon' }, icon('lock', 22)),
      h('p', { class: 'banner-text' }, h('strong', {}, 'Your account is frozen.'),
        ' You can see your balances, but money cannot move. Please contact the bank.'));
  }
  return null;
}

// ---------- Account cards ----------
function accountCard(a) {
  const overdrawn = a.balance < 0;
  const rows = a.type === 'CURRENT'
    ? [['Available', money(a.available)], ['Overdraft', money(a.overdraftLimit)]]
    : [['Available', money(Math.max(0, a.available))], ['Keeps at least', money(SAVINGS_MIN)]];
  return h('article', { class: `account-card account-${a.type.toLowerCase()}`, id: `card-${a.accountId}`, 'aria-labelledby': `acc-${a.accountId}` },
    cardFacets(),
    h('div', { class: 'account-top' },
      h('h2', { id: `acc-${a.accountId}` }, `${typeName(a)} account`),
      a.status !== 'ACTIVE' ? statusBadge(a.status)
        : a.type === 'CURRENT' ? h('span', { class: 'card-chip', 'aria-hidden': 'true' }) : icon('savings', 24)),
    h('p', { class: 'balance', dataset: { balance: String(a.balance) } },
      h('span', { class: 'balance-value' }, bigMoney(a.balance)), overdrawn ? h('span', { class: 'tag' }, 'In overdraft') : null),
    h('p', { class: 'account-number' }, h('span', { class: 'sr-only' }, 'Account number '), formatAccountNumber(a.accountNumber),
      copyButton(a.accountNumber, `Copy ${typeName(a)} account number`)),
    h('dl', { class: 'card-facts' }, rows.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v)))));
}

function openSavingsCard() {
  return h('a', { class: 'account-card account-empty', href: '#/open-savings' },
    h('span', { class: 'icon-tile' }, icon('plus', 24)),
    h('strong', {}, 'Open a Savings account'),
    h('span', { class: 'muted small' }, `Start with ${money(SAVINGS_MIN)} or more`));
}

const signOf = (t) => (t.direction === 'OUT' ? '−' : t.direction === 'IN' ? '+' : '');
const toneOf = (t) => (t.status === 'FAILED' ? 'failed' : t.direction === 'OUT' ? 'debit' : t.direction === 'IN' ? 'credit' : '');

function otherSide(t) {
  if (t.type === 'DEPOSIT') return `To ${formatAccountNumber(t.to)}`;
  if (t.type === 'WITHDRAWAL') return `From ${formatAccountNumber(t.from)}`;
  if (t.direction === 'IN') return t.from ? `From ${formatAccountNumber(t.from)}` : `To ${formatAccountNumber(t.to)}`;
  return t.to ? `To ${withBank(t.to, t.toBank)}` : '';
}

function titleOf(t) {
  if (t.type !== 'TRANSFER_EXTERNAL') return TYPE_LABELS[t.type] || t.type;
  if (t.toBank) return 'Transfer (another bank)';
  return t.direction === 'IN' ? 'Transfer received' : 'Transfer (other customer)';
}
// The other person's account number, so it can be copied for the next transfer.
const otherNumber = (t) => (t.type === 'TRANSFER_EXTERNAL' ? (t.direction === 'IN' ? t.from : t.to) : null);

function transactionList(items, { showId = false } = {}) {
  if (!items.length) return h('p', { class: 'muted empty' }, showId ? 'No transactions match.' : 'No transactions yet. Make a deposit to get started.');
  return h('ul', { class: 'tx-list' }, items.map((t) => h('li', { class: 'tx' },
    h('span', { class: `tx-icon tx-icon-${toneOf(t) || 'own'}` }, icon(TYPE_ICONS[t.type])),
    h('div', { class: 'tx-main' },
      h('span', { class: 'tx-title' }, titleOf(t)),
      h('span', { class: 'muted small tx-sub' }, otherSide(t), otherNumber(t) ? copyButton(otherNumber(t), 'Copy this account number') : null),
      showId ? h('span', { class: 'muted small tx-id' }, 'ID ', h('code', { title: t.transactionId }, shortId(t.transactionId))) : null),
    h('div', { class: 'tx-side' },
      h('span', { class: `tx-amount ${toneOf(t)}` }, signOf(t), money(t.amount)),
      h('span', { class: 'muted small tx-date' }, dateTime(t.createdAt)),
      t.status === 'COMPLETED' ? null : h('span', { class: 'tx-status' }, statusBadge(t.status),
        t.failureCode ? h('span', { class: 'note', title: t.failureCode }, FAILURE_TEXT[t.failureCode] || t.failureCode) : null)))));
}

// ---------- Dashboard ----------
async function historySince(from) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const res = await api.history({ from: from.toISOString(), page, size: 100 });
    items.push(...res.items);
    if (!res.items.length || items.length >= res.total) return items;
  }
}

export function dashboardView({ registerTimer }) {
  const skeleton = (cls) => h('div', { class: `skeleton ${cls}`, 'aria-hidden': 'true' });
  const total = h('span', { class: 'hero-amount' }, '…');
  const count = h('span', { class: 'hero-count' });
  const cards = h('div', { class: 'account-row', 'aria-busy': 'true' }, skeleton('skeleton-card'), skeleton('skeleton-card'));
  const recent = h('div', {}, skeleton('skeleton-line'), skeleton('skeleton-line'), skeleton('skeleton-line'));
  const chartSlot = h('div', {}, skeleton('skeleton-chart'));
  const insightSlot = h('div', {}, skeleton('skeleton-chart'));
  const frozenSlot = h('div', { class: 'dash-frozen' });
  const updated = h('p', { class: 'muted small' });
  let lastSeen = null;

  async function loadCharts(accounts) {
    const now = new Date();
    const from = new Date(Math.min(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 30), new Date(now.getFullYear(), now.getMonth(), 1)));
    const items = await historySince(from);
    chartSlot.replaceChildren(balanceChart(balanceSeries(accounts, items)));
    insightSlot.replaceChildren(insightBars(monthSummary(items)));
  }

  // While frozen, the links to the money pages are off. They come back at the next refresh after an unfreeze.
  let page = null;
  function lockLinks(frozen) {
    page.querySelectorAll('.hero-cta, .quick, .account-empty').forEach((a) => {
      const href = a.dataset.to || a.getAttribute('href');
      if (href === '#/card') return;
      a.dataset.to = href;
      if (frozen) { a.removeAttribute('href'); a.setAttribute('role', 'link'); a.setAttribute('aria-disabled', 'true'); }
      else { a.setAttribute('href', href); a.removeAttribute('role'); a.removeAttribute('aria-disabled'); }
    });
  }

  async function load() {
    try {
      const [accounts, history] = await Promise.all([api.myAccounts(), api.history({ size: 6 })]);
      const before = new Map([...cards.querySelectorAll('[data-balance]')].map((el) => [el.closest('article').id, el.dataset.balance]));
      const sum = accounts.reduce((s, a) => s + cents(a.balance), 0) / 100;
      total.textContent = money(sum);
      count.textContent = ` in ${accounts.length} account${accounts.length === 1 ? '' : 's'}`;
      cards.replaceChildren(...accounts.map(accountCard), ...(accounts.some((a) => a.type === 'SAVINGS') ? [] : [openSavingsCard()]));
      cards.setAttribute('aria-busy', 'false');
      // Live update: briefly highlight a balance that changed since the last refresh.
      accounts.forEach((a) => {
        const old = before.get(`card-${a.accountId}`);
        if (old !== undefined && Number(old) !== a.balance) cards.querySelector(`#card-${a.accountId} .balance`).classList.add('flash');
      });
      frozenSlot.replaceChildren(frozenBanner(accounts) || '');
      lockLinks(isFrozen(accounts));
      recent.replaceChildren(transactionList(history.items));
      updated.textContent = `Updated ${new Date().toLocaleTimeString('en-GB')}`;
      // The charts read more history, so only load them again after a new transaction.
      const seen = `${history.total}:${sum}`;
      if (seen !== lastSeen) {
        await loadCharts(accounts);
        lastSeen = seen;
      }
    } catch (err) {
      if (err.code !== 'ERR_SESSION_EXPIRED') showError(err, { scroll: false }); // runs every 30 seconds: do not move the page
    }
  }
  registerTimer(setInterval(load, 30000)); // live balances while the page is open (each refresh is an audited balance inquiry)

  const action = (href, name, label, soft = false) => h('a', { class: 'quick', href },
    h('span', { class: `tile${soft ? ' tile-soft' : ''}` }, icon(name, 24)), h('span', {}, label));
  const user = session.user;
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  page = h('div', {}, frozenSlot, h('div', { class: 'dash' },
    h('section', { class: 'dash-hero', 'aria-labelledby': 'page-title' },
      h('div', { class: 'hero-text' },
        h('h1', { id: 'page-title', tabindex: '-1' }, `${greeting}, ${user.fullName.split(' ')[0]}`),
        h('p', { class: 'hero-total' }, h('span', { class: 'sr-only' }, 'Total balance '), total, count),
        updated),
      h('a', { class: 'btn btn-primary hero-cta', href: '#/transfer' }, icon('transfer'), 'New transfer')),
    h('div', { class: 'dash-cards' }, cards),
    h('section', { class: 'card dash-quick', 'aria-labelledby': 'quick-title' },
      h('h2', { id: 'quick-title' }, 'Quick actions'),
      h('p', { class: 'muted small quick-hint' }, 'Move money in, out or between accounts.'),
      h('nav', { class: 'quick-row', 'aria-labelledby': 'quick-title' },
        action('#/transfer', 'transfer', 'Transfer'), action('#/deposit', 'deposit', 'Deposit'),
        action('#/withdraw', 'withdraw', 'Withdraw'), action('#/card', 'card', 'My card', true))),
    h('section', { class: 'card dash-chart', 'aria-labelledby': 'chart-title' },
      h('h2', { id: 'chart-title' }, 'Balance, last 30 days'), chartSlot),
    h('section', { class: 'card dash-month', 'aria-labelledby': 'insight-title' },
      h('h2', { id: 'insight-title' }, `Spending in ${new Date().toLocaleDateString('en-GB', { month: 'long' })}`), insightSlot),
    h('section', { class: 'card dash-recent', 'aria-labelledby': 'recent-title' },
      h('div', { class: 'card-head' }, h('h2', { id: 'recent-title' }, 'Latest transactions'), h('a', { href: '#/history' }, 'See all')), recent)));
  load();
  return page;
}

// ---------- Deposit and Withdraw ----------
function cashView({ go }, kind) {
  const deposit = kind === 'deposit';
  const slot = h('div', {}, h('p', { class: 'muted' }, 'Loading accounts…'));

  api.myAccounts().then((accounts) => {
    if (!accounts.length) { slot.replaceChildren(h('p', {}, 'You have no accounts yet.')); return; }
    const select = h('select', { class: 'input' }, accounts.map(accountOption));
    const amount = amountInput();
    const amountField = field({ label: 'Amount (USD)', input: amount, lead: '$' });
    const preview = h('p', { class: 'preview', 'aria-live': 'polite' });
    const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, deposit ? 'Review deposit' : 'Review withdrawal');
    submit.disabled = isFrozen(accounts);
    const account = () => accounts.find((a) => a.accountId === select.value);
    // The most that can leave as cash now: the balance rule and what is left of the 24-hour cash limit.
    const most = () => Math.max(0, Math.min(account().available, account().cashLeft));
    const rulesText = h('p', { class: 'muted small' });
    const after = (value) => (cents(account().balance) + (deposit ? 1 : -1) * cents(value)) / 100;

    function refresh() {
      const value = parseAmount(amount);
      amountField.setError('');
      if (!deposit) {
        const a = account();
        rulesText.textContent = `Cash limit: ${money(a.cashLimit)} from one account in 24 hours, ${money(a.cashLeft)} left now. ${a.type === 'CURRENT'
          ? `This account can go down to ${money(-a.overdraftLimit)} (overdraft).` : `Savings must keep ${money(SAVINGS_MIN)}.`}`;
      }
      preview.textContent = value && (deposit || cents(value) <= cents(most()))
        ? `Balance after: ${money(after(value))}`
        : deposit ? `Balance now: ${money(account().balance)}` : `Available to withdraw: ${money(most())}`;
    }
    [select, amount].forEach((el) => el.addEventListener('input', refresh));
    refresh();

    slot.replaceChildren(frozenBanner(accounts) || '', h('form', { class: 'card stack form-card', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      clearBanners();
      const a = account();
      const value = parseAmount(amount);
      if (!value) { amountField.setError(AMOUNT_ERROR); amount.focus(); return; }
      if (!deposit && cents(value) > cents(most())) {
        submit.disabled = true;
        const err = await sendRefusal((key) => api.withdraw({ accountId: a.accountId, amount: value, onlyRefusal: true }, key));
        submit.disabled = false;
        if (err?.code === 'ERR_INSUFFICIENT_FUNDS') await insufficientFundsModal(a, Number(value), err.message);
        else if (err?.code === 'ERR_LIMIT_EXCEEDED') amountField.setError(`Over the cash limit. ${err.message}`);
        else if (err) ignoreExpired(err);
        amount.focus();
        return;
      }
      const balance = after(value);
      const overdraft = !deposit && balance < 0;
      await confirmMovement({
        go,
        title: overdraft ? 'Overdraft warning' : deposit ? 'Confirm deposit' : 'Confirm withdrawal',
        overdraft,
        intro: overdraft ? `This withdrawal uses ${money(-balance)} of your ${money(a.overdraftLimit)} overdraft.` : null,
        rows: [[deposit ? 'To' : 'From', accountLabel(a)], ['Amount', h('strong', {}, money(value))], ['Balance after', money(balance)]],
        confirmLabel: `${deposit ? 'Deposit' : 'Withdraw'} ${money(value)}`,
        details: [kind, a.accountId, cents(value)],
        send: (key) => api[kind]({ accountId: a.accountId, amount: value }, key),
        onFunds: (message) => insufficientFundsModal(a, Number(value), message),
        fieldFor: { ERR_LIMIT_EXCEEDED: amountField, ERR_INVALID_AMOUNT: amountField },
      });
    } },
    field({ label: deposit ? 'Deposit into' : 'Withdraw from', input: select, lead: deposit ? 'deposit' : 'withdraw' }), amountField,
    quickAmounts(amount, [20, 50, 100, 200]), preview,
    deposit ? null : rulesText,
    h('div', { class: 'form-actions' }, submit, h('a', { class: 'btn btn-secondary btn-block', href: '#/dashboard' }, 'Cancel'))));
  }).catch(ignoreExpired);

  return h('div', { class: 'stack-lg narrow' },
    pageHeader(deposit ? 'Deposit money' : 'Withdraw money', deposit ? 'Add money to one of your accounts.' : 'Take money out of one of your accounts.', kind), slot);
}
export const depositView = (ctx) => cashView(ctx, 'deposit');
export const withdrawView = (ctx) => cashView(ctx, 'withdraw');

// An amount the page already knows is too much still goes to the server, so the refusal is saved in
// the history and the audit log. onlyRefusal: the server never moves money for this request.
async function sendRefusal(send) {
  try { await send(crypto.randomUUID()); return null; } catch (err) { return err; }
}

// Confirmation window, the request itself and the error handling for every money movement.
async function confirmMovement({ go, title, overdraft = false, intro, rows, confirmLabel, details, send, onFunds, onDone, fieldFor = {} }) {
  let failure = null;
  let result = null;
  const answer = await openModal({
    title,
    tone: overdraft ? 'warning' : 'neutral',
    body: [intro ? h('p', {}, intro) : null, h('dl', { class: 'facts facts-lg' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))],
    actions: [
      { label: 'Cancel', kind: 'secondary', value: null },
      { label: confirmLabel, kind: overdraft ? 'warning' : 'primary', value: 'send' },
    ],
    onConfirm: async (_, button) => {
      button.disabled = true; // no double submit
      button.textContent = 'Sending…';
      try { result = await send(keyFor(details)); } catch (err) { failure = err; }
      settle(failure);
      return true; // close the window either way
    },
  });
  if (failure) {
    // The server is the final judge: it checks every rule again under the lock.
    if (failure.code === 'ERR_INSUFFICIENT_FUNDS' && onFunds) await onFunds(failure.message);
    else if (fieldFor[failure.code]) fieldFor[failure.code].fail(failure.message);
    else if (failure.code === 'ERR_DUPLICATE_REQUEST') showBanner('info', 'This was already sent once, so nothing was sent again. Check your transactions.');
    else if (failure.code === 'ERR_NETWORK' || failure.status >= 500) showBanner('error', 'We did not get an answer. Check your transactions first. Sending the same details again is safe.', failure.code);
    else ignoreExpired(failure);
    return;
  }
  if (!answer || !result) return;
  if (onDone) { onDone(result); return; }
  lastReceipt = result;
  go('#/receipt');
}

// ---------- Open a Savings account ----------
export function openSavingsView({ go }) {
  const slot = h('div', {}, h('p', { class: 'muted' }, 'Loading accounts…'));
  api.myAccounts().then((accounts) => {
    if (accounts.some((a) => a.type === 'SAVINGS')) { go('#/dashboard'); return; }
    const src = accounts.find((a) => a.type === 'CURRENT');
    if (!src) { slot.replaceChildren(h('p', {}, 'You need a Current account first.')); return; }
    // Savings start with the customer's own money, never with the overdraft.
    if (!isFrozen(accounts) && src.balance < SAVINGS_MIN) {
      slot.replaceChildren(h('div', { class: 'card stack form-card' },
        h('p', {}, `You need at least ${money(SAVINGS_MIN)} in your Current account. You have ${money(src.balance)}.`),
        h('a', { class: 'btn btn-primary btn-block', href: '#/deposit' }, 'Deposit money first')));
      return;
    }
    const amount = amountInput();
    const amountField = field({ label: 'First deposit (USD)', input: amount, lead: '$', hint: `Moved from your Current account. Between ${money(SAVINGS_MIN)} and ${money(src.balance)}.` });
    slot.replaceChildren(frozenBanner(accounts) || '', h('form', { class: 'card stack form-card', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      clearBanners();
      const value = parseAmount(amount);
      const ok = value && cents(value) >= cents(SAVINGS_MIN) && cents(value) <= cents(src.balance);
      amountField.setError(ok ? '' : `Enter an amount between ${money(SAVINGS_MIN)} and ${money(src.balance)}.`);
      if (!ok) { amount.focus(); return; }
      await confirmMovement({
        go,
        title: 'Open Savings account',
        rows: [['From', accountLabel(src)], ['First deposit', h('strong', {}, money(value))], ['Current balance after', money((cents(src.balance) - cents(value)) / 100)]],
        confirmLabel: 'Open account',
        details: ['open-savings', src.accountId, cents(value)],
        send: (key) => api.openSavings({ type: 'SAVINGS', fromAccountId: src.accountId, amount: value }, key),
        onDone: () => { go('#/dashboard'); showBanner('success', 'Your Savings account is open.'); },
      });
    } }, amountField, quickAmounts(amount, [100, 200, 500]),
    h('div', { class: 'form-actions' },
      h('button', { type: 'submit', class: 'btn btn-primary btn-block', disabled: isFrozen(accounts) }, 'Review'),
      h('a', { class: 'btn btn-secondary btn-block', href: '#/dashboard' }, 'Cancel'))));
  }).catch(ignoreExpired);
  return h('div', { class: 'stack-lg narrow' }, pageHeader('Open a Savings account', `Earn interest. Keep at least ${money(SAVINGS_MIN)} in it.`, 'savings'), slot);
}

// ---------- Transfer ----------
export function transferView({ go }) {
  const wrapper = h('div', { class: 'stack-lg narrow-md' }, pageHeader('Transfer money', 'Move money between your accounts, to another customer or to another bank.', 'transfer'));
  const formSlot = h('div', {}, h('p', { class: 'muted' }, 'Loading accounts…'));
  wrapper.append(formSlot);

  api.myAccounts().then((accounts) => {
    if (!accounts.length) { formSlot.replaceChildren(h('p', {}, 'You have no accounts yet.')); return; }
    formSlot.replaceChildren(frozenBanner(accounts) || '', buildForm(accounts));
  }).catch((err) => { if (err.code !== 'ERR_SESSION_EXPIRED') showError(err); });

  function buildForm(accounts) {
    const option = accountOption;
    const from = h('select', { class: 'input', required: true }, accounts.map(option));
    const ownTarget = h('select', { class: 'input' });
    const external = h('input', { type: 'text', inputmode: 'numeric', maxlength: '20', class: 'input', placeholder: '10-digit account number', autocomplete: 'off' });
    const amount = amountInput();
    const note = h('input', { type: 'text', maxlength: '140', class: 'input', autocomplete: 'off' });

    const toOwn = h('input', { type: 'radio', name: 'to-kind', id: 'to-own', value: 'own', checked: accounts.length > 1 });
    const paid = usePayLink(); // account number from a scanned payment code
    const toOther = h('input', { type: 'radio', name: 'to-kind', id: 'to-other', value: 'other', checked: accounts.length < 2 || Boolean(paid) });
    const toBank = h('input', { type: 'radio', name: 'to-kind', id: 'to-bank', value: 'bank' });
    const bank = h('select', { class: 'input' }, OTHER_BANKS.map((b) => h('option', { value: b }, b)));
    const bankNumber = h('input', { type: 'text', maxlength: '42', class: 'input', placeholder: 'Account number or IBAN', autocomplete: 'off' });
    const cleanNumber = () => bankNumber.value.replace(/\s/g, '').toUpperCase();
    if (paid) { external.value = paid; toOwn.checked = false; }
    if (accounts.length < 2) toOwn.disabled = true;

    const fromField = field({ label: 'From account', input: from, lead: 'withdraw' });
    const ownField = field({ label: 'To my account', input: ownTarget, lead: 'deposit' });
    const externalField = field({ label: 'Recipient account number', input: external, lead: 'user', hint: 'The 10-digit number of another Delta Bank customer.' });
    const bankField = field({ label: 'Bank', input: bank, lead: 'bank' });
    const bankNumberField = field({ label: 'Account number at that bank', input: bankNumber, lead: 'user', hint: 'Demo: the money leaves your account, but no real bank receives it.' });
    const amountField = field({ label: 'Amount (USD)', input: amount, lead: '$', hint: 'Up to 2 decimals.' });
    const noteField = field({ label: 'Reference (optional)', input: note, hint: 'Shown on the receipt, for example Rent for December.' });
    const availability = h('p', { class: 'availability', 'aria-live': 'polite' });
    const after = h('p', { class: 'after-line', 'aria-live': 'polite' });

    const recipient = () => external.value.replace(/[\s-]/g, ''); // numbers are shown with spaces, so accept them
    function sourceAccount() { return accounts.find((a) => a.accountId === from.value); }
    function refresh() {
      const src = sourceAccount();
      ownTarget.replaceChildren(...accounts.filter((a) => a.accountId !== src.accountId).map(option));
      const own = toOwn.checked;
      ownField.hidden = !own;
      externalField.hidden = !toOther.checked;
      bankField.hidden = !toBank.checked;
      bankNumberField.hidden = !toBank.checked;
      availability.textContent = src.frozen ? `Available: ${money(0)} while your account is frozen` : src.type === 'CURRENT'
        ? `Available: ${money(src.available)} (balance ${money(src.balance)} + overdraft ${money(src.overdraftLimit)})`
        : `Available: ${money(Math.max(0, src.available))} (Savings must keep ${money(SAVINGS_MIN)})`;
    }
    [from, toOwn, toOther, toBank].forEach((el) => el.addEventListener('change', refresh));
    refresh();
    // Shows what the source account will hold after the transfer, as the amount is typed.
    function showAfter() {
      const value = parseAmount(amount);
      const src = sourceAccount();
      if (!value) { after.replaceChildren(); return; }
      const left = (cents(src.balance) - cents(value)) / 100;
      after.replaceChildren(h('span', {}, `${typeName(src)} after transfer`), h('strong', { class: left < 0 ? 'negative' : '' }, money(left)));
    }
    [from, amount].forEach((el) => el.addEventListener('input', showAfter));
    from.addEventListener('change', showAfter);

    const submit = h('button', { type: 'submit', class: 'btn btn-primary', disabled: isFrozen(accounts) }, 'Review transfer');

    async function onSubmit(e) {
      e.preventDefault();
      clearBanners();
      const src = sourceAccount();
      const value = parseAmount(amount);
      const errors = {
        amount: value ? '' : AMOUNT_ERROR,
        external: toOther.checked && !/^\d{10}$/.test(recipient()) ? 'Enter the 10-digit account number.' : '',
        bank: toBank.checked && !/^[A-Z0-9]{8,34}$/.test(cleanNumber()) ? 'Enter 8 to 34 letters and digits.' : '',
      };
      if (!errors.external && toOther.checked && accounts.some((a) => a.accountNumber === recipient())) {
        errors.external = src.accountNumber === recipient() ? 'You cannot transfer to the same account.' : '';
      }
      amountField.setError(errors.amount);
      externalField.setError(errors.external);
      bankNumberField.setError(errors.bank);
      if (errors.amount || errors.external || errors.bank) {
        // The first wrong field from the top of the form.
        if (errors.external) externalField.fail(errors.external);
        else if (errors.bank) bankNumberField.fail(errors.bank);
        else amountField.fail(errors.amount);
        return;
      }

      const a = Number(value);
      const target = toOwn.checked
        ? accounts.find((x) => x.accountId === ownTarget.value)
        : toBank.checked ? { accountNumber: cleanNumber(), bank: bank.value } : { accountNumber: recipient() };
      const newBalance = (cents(src.balance) - cents(value)) / 100;

      const reference = note.value.trim() || undefined;
      const body = {
        fromAccountId: src.accountId,
        ...(toOwn.checked ? { toAccountId: target.accountId } : { toAccountNumber: target.accountNumber, toBank: target.bank }),
        amount: value,
        description: reference,
      };

      // Who gets the money: one wrong digit could be another customer.
      let owner = null;
      if (toOther.checked) {
        submit.disabled = true;
        try {
          owner = (await api.lookup(target.accountNumber)).name;
        } catch (err) {
          if (err.code === 'ERR_ACCOUNT_NOT_FOUND') externalField.fail(err.message); else ignoreExpired(err);
          return;
        } finally { submit.disabled = false; }
      }

      // Client-side check of the overdraft rule. The server checks again inside the transaction.
      if (cents(value) > cents(src.available)) {
        submit.disabled = true;
        const err = await sendRefusal((key) => api.transfer({ ...body, onlyRefusal: true }, key));
        submit.disabled = false;
        if (err?.code === 'ERR_INSUFFICIENT_FUNDS') await insufficientFundsModal(src, a, err.message);
        else if (err) ignoreExpired(err);
        amount.focus();
        return;
      }

      const overdraft = src.type === 'CURRENT' && newBalance < 0;
      const to = target.bank ? withBank(target.accountNumber, target.bank) : target.type ? accountLabel(target) : [h('strong', {}, owner), h('br'), formatAccountNumber(target.accountNumber)];
      await confirmMovement({
        go,
        title: overdraft ? 'Overdraft warning' : 'Confirm transfer',
        overdraft,
        intro: overdraft ? `This transfer uses ${money(-newBalance)} of your ${money(src.overdraftLimit)} overdraft. Your Current balance will be negative.` : null,
        rows: [['From', accountLabel(src)], ['To', to], ['Amount', h('strong', {}, money(a))],
          ...(reference ? [['Reference', reference]] : []),
          ['Balance after', h('span', { class: newBalance < 0 ? 'negative' : '' }, money(newBalance))]],
        confirmLabel: overdraft ? 'Use overdraft and send' : `Send ${money(a)}`,
        details: ['transfer', src.accountId, target.bank, target.accountNumber, cents(value), reference],
        send: (key) => api.transfer(body, key),
        onFunds: (message) => insufficientFundsModal(src, a, message),
        fieldFor: { ERR_INVALID_AMOUNT: amountField, ...(toOther.checked && { ERR_ACCOUNT_NOT_FOUND: externalField }) },
      });
    }

    const form = h('form', { class: 'card form-card grid grid-form', novalidate: true, onsubmit: onSubmit },
      h('fieldset', { class: 'segmented col-12' },
        h('legend', {}, 'Send to'),
        h('div', { class: 'seg' },
          toOwn, h('label', { for: 'to-own' }, 'My other account'),
          toOther, h('label', { for: 'to-other' }, 'Another customer'),
          // Demo only: a real transfer to another bank needs a payment network.
          toBank, h('label', { for: 'to-bank' }, 'Another bank', h('small', {}, 'Demo')))),
      h('div', { class: 'col-12' }, fromField, availability),
      h('div', { class: 'col-12 stack' }, ownField, externalField, bankField, bankNumberField),
      h('div', { class: 'col-6' }, amountField, quickAmounts(amount, [20, 50, 100])),
      h('div', { class: 'col-6' }, noteField),
      h('div', { class: 'col-12' }, after),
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
        h('dt', {}, 'Most you can use'), h('dd', {}, h('strong', {}, money(src.available))))]
    : [h('p', {}, serverMessage || `A Savings account must keep at least ${money(SAVINGS_MIN)}.`),
      h('dl', { class: 'facts' },
        h('dt', {}, 'Requested'), h('dd', {}, money(amount)),
        h('dt', {}, 'Most you can use'), h('dd', {}, h('strong', {}, money(Math.max(0, src.available)))))];
  body.push(h('p', { class: 'muted' }, 'No money moved and your balance has not changed.'));
  return openModal({
    title: 'Not enough money',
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
    ['Type', titleOf({ ...r, direction: 'OUT' })],
    ...(r.from ? [['From', formatAccountNumber(r.from)]] : []),
    ...(r.to ? [['To', h('span', { class: 'with-copy' }, withBank(r.to, r.toBank), copyButton(r.to, 'Copy this account number'))]] : []),
    ['Amount', h('strong', {}, money(r.amount))],
    ...(r.description ? [['Reference', r.description]] : []),
    ['Status', statusBadge(r.status)],
    ...(Array.isArray(r.balancesAfter) ? r.balancesAfter.map((b) => [b.accountNumber, b.balance]) : Object.entries(r.balancesAfter)).map(([n, b]) => [`New balance ${formatAccountNumber(n)}`, money(b)]),
  ];
  const done = { DEPOSIT: 'Deposit complete', WITHDRAWAL: 'Withdrawal complete' }[r.type] || 'Transfer complete';
  const again = { DEPOSIT: ['#/deposit', 'New deposit'], WITHDRAWAL: ['#/withdraw', 'New withdrawal'] }[r.type] || ['#/transfer', 'New transfer'];
  return h('div', { class: 'stack-lg narrow' },
    h('header', { class: 'success-head' },
      h('span', { class: 'success-mark' }, icon('check', 40)),
      h('h1', { id: 'page-title', tabindex: '-1' }, done),
      h('p', { class: 'success-amount' }, money(r.amount)),
      h('p', { class: 'muted' }, 'Your balances are updated.')),
    h('article', { class: 'card receipt', 'aria-labelledby': 'receipt-title' },
      h('div', { class: 'receipt-head' }, h('h2', { id: 'receipt-title' }, 'Receipt'), h('span', { class: 'receipt-brand' }, 'Delta Bank')),
      h('dl', { class: 'facts facts-lg' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))),
    h('div', { class: 'actions no-print' },
      h('a', { class: 'btn btn-primary', href: '#/dashboard' }, 'Back to dashboard'),
      h('a', { class: 'btn btn-secondary', href: again[0] }, again[1]),
      h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => window.print() }, icon('print'), 'Print receipt')));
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
    h('option', { value: a.accountId }, accountLabel(a))))).catch(() => {});

  async function load() {
    try {
      const res = await api.history({ accountId: accountSel.value, type: typeSel.value, from: dayStart(fromDate.value), to: dayEnd(toDate.value), page, size: 10 });
      results.replaceChildren(
        h('p', { class: 'muted small' }, `${res.total} transaction${res.total === 1 ? '' : 's'} found`),
        transactionList(res.items, { showId: true }));
      const pages = Math.max(1, Math.ceil(res.total / res.size));
      pager.replaceChildren(
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', disabled: page <= 1, onclick: () => { page -= 1; load(); } }, icon('back', 18), 'Previous'),
        h('span', { class: 'pager-text' }, `Page ${page} of ${pages}`),
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', disabled: page >= pages, onclick: () => { page += 1; load(); } }, 'Next', icon('next', 18)));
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
    pageHeader('Transaction history', 'Every deposit, withdrawal and transfer on your accounts, including refused attempts.', 'list'),
    filters, h('section', { class: 'card' }, results, pager));
}
