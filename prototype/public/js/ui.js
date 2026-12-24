// UI helpers: element builder, money format, error banners, accessible modals.
// All text is added as text nodes (never innerHTML), so data from the server
// cannot inject HTML or scripts (XSS defence, M2 section 4.2).

import { icon, ICON_NAMES } from './icons.js';

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'style') el.style.cssText = value; // allowed by the Content-Security-Policy, a style attribute is not
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const money = (n) => usd.format(n);
const plain = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// A big amount with a small dollar sign, for balances on the account cards.
export const bigMoney = (n) => [n < 0 ? '−' : '', h('span', { class: 'cur' }, '$'), plain.format(Math.abs(n))];
export const dateTime = (iso) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
// A date field gives a local day without a time. The API filters on exact times,
// so send the first and the last moment of that day.
export const dayStart = (day) => (day ? new Date(`${day}T00:00:00`).toISOString() : '');
export const dayEnd = (day) => (day ? new Date(`${day}T23:59:59.999`).toISOString() : '');
// Groups of four: 1000 0000 01, and the same for a longer number at another bank.
export const formatAccountNumber = (n) => n.replace(/(.{4})(?=.)/g, '$1 ');

// Copies a number and shows a tick for a moment. text: also write the label on the button.
export function copyButton(value, label, { text = false } = {}) {
  const name = h('span', { class: text ? '' : 'sr-only', 'aria-live': 'polite' }, label);
  const paint = (iconName, words) => { name.textContent = words; button.replaceChildren(icon(iconName, text ? 20 : 18), name); };
  const button = h('button', { type: 'button', class: text ? 'btn btn-secondary' : 'copy-button', title: label, onclick: async () => {
    try {
      await navigator.clipboard.writeText(value);
      paint('check', 'Copied');
      setTimeout(() => paint('copy', label), 1600);
    } catch { showBanner('error', `Copying is not allowed in this browser. The number is ${value}.`); }
  } });
  paint('copy', label);
  return button;
}

export const shortId = (id) => (id ? `${id.slice(0, 8)}…` : '');

export const TYPE_LABELS = {
  DEPOSIT: 'Deposit',
  WITHDRAWAL: 'Withdrawal',
  TRANSFER_INTERNAL: 'Transfer (own accounts)',
  TRANSFER_EXTERNAL: 'Transfer (sent or received)',
  INTEREST: 'Interest',
};

// Failure codes in plain words for the transaction list.
export const FAILURE_TEXT = {
  ERR_INSUFFICIENT_FUNDS: 'Not enough money',
  ERR_ACCOUNT_FROZEN: 'Account frozen',
  ERR_INVALID_AMOUNT: 'Amount not allowed',
  ERR_ACCOUNT_NOT_FOUND: 'Account not found',
  ERR_SAME_ACCOUNT: 'Same account on both sides',
  ERR_VALIDATION: 'Details not valid',
  ERR_LIMIT_EXCEEDED: 'Over the daily cash limit',
};

// ---------- Banners (role="alert" so screen readers announce them) ----------

const bannerRegion = () => document.getElementById('banner-region');

export function clearBanners() {
  bannerRegion().replaceChildren();
}

// kind: 'error' | 'warning' | 'success' | 'info'
// The message is at the top of the page, so scroll to it. Not for background refreshes (scroll: false).
export function showBanner(kind, message, code = null, { scroll = true } = {}) {
  const icons = { error: 'error', warning: 'alert', success: 'check', info: 'info' };
  const banner = h('div', { class: `banner banner-${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    h('span', { class: 'banner-icon' }, icon(icons[kind], 22)),
    h('p', { class: 'banner-text' }, message, code ? h('span', { class: 'banner-code' }, code) : null),
    h('button', { class: 'banner-close', type: 'button', 'aria-label': 'Dismiss message', onclick: () => banner.remove() }, icon('cross', 18)));
  bannerRegion().replaceChildren(banner);
  if (scroll) banner.scrollIntoView({ block: 'nearest' });
  return banner;
}

export function showError(err, options) {
  showBanner('error', err.message || 'Something went wrong.', err.code || 'ERR_INTERNAL', options);
}

// ---------- Form fields with labels, hints and inline errors ----------

// lead: an icon name or a short text shown inside the box before the input; trail: a button after it.
let fieldCounter = 0;
export function field({ label, input, hint = null, lead = null, trail = null }) {
  const id = input.id || `f${++fieldCounter}`;
  input.id = id;
  const hintEl = hint ? h('p', { class: 'field-hint', id: `${id}-hint` }, hint) : null;
  const errorEl = h('p', { class: 'field-error', id: `${id}-error`, hidden: true });
  input.setAttribute('aria-describedby', [hintEl && hintEl.id, errorEl.id].filter(Boolean).join(' '));
  const box = lead || trail
    ? h('div', { class: 'input-wrap' },
      lead ? h('span', { class: 'input-lead', 'aria-hidden': 'true' }, ICON_NAMES.has(lead) ? icon(lead, 20) : lead) : null, input, trail)
    : input;
  const wrapper = h('div', { class: 'field' }, h('label', { for: id }, label), box, hintEl, errorEl);
  wrapper.setError = (message) => {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  };
  // Shows the message under this field and brings the customer to it.
  wrapper.fail = (message) => {
    wrapper.setError(message);
    input.focus({ preventScroll: true });
    wrapper.scrollIntoView({ block: 'center' });
  };
  return wrapper;
}

// ---------- Modal dialog: focus trap, Esc to cancel, focus returns afterwards ----------

/**
 * Opens a modal and resolves with the value of the button pressed (or null on Esc / Cancel).
 * tone: 'neutral' | 'warning' | 'danger' | 'error'
 */
export function openModal({ title, body, tone = 'neutral', code = null, actions, onConfirm = null }) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const titleId = `modal-title-${Date.now()}`;
    const descId = `${titleId}-desc`;

    const close = (value) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      document.getElementById('app').removeAttribute('aria-hidden');
      if (previousFocus && previousFocus.focus) previousFocus.focus();
      resolve(value);
    };

    const buttons = actions.map((a) => h('button', {
      type: 'button',
      class: `btn btn-${a.kind || 'secondary'}`,
      onclick: async (e) => {
        if (a.value !== null && onConfirm) {
          const ok = await onConfirm(a.value, e.currentTarget);
          if (ok === false) return;
        }
        close(a.value);
      },
    }, a.label));

    const icons = { warning: 'alert', danger: 'alert', error: 'error', neutral: 'info' };
    const dialog = h('div', {
      class: `modal modal-${tone}`,
      role: tone === 'neutral' ? 'dialog' : 'alertdialog',
      'aria-modal': 'true',
      'aria-labelledby': titleId,
      'aria-describedby': descId,
    },
    h('div', { class: 'modal-header' },
      h('span', { class: 'modal-icon' }, icon(icons[tone], 24)),
      h('h2', { id: titleId }, title)),
    code ? h('p', { class: 'modal-code' }, h('strong', {}, code)) : null,
    h('div', { class: 'modal-body', id: descId }, body),
    h('div', { class: 'modal-actions' }, buttons));

    const overlay = h('div', { class: 'modal-overlay' }, dialog);

    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); close(null); return; }
      if (e.key !== 'Tab') return;
      const focusable = [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.disabled);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }

    document.body.append(overlay);
    document.getElementById('app').setAttribute('aria-hidden', 'true');
    document.addEventListener('keydown', onKey, true);
    // Focus the first input if there is one, otherwise the safe (first) button.
    (dialog.querySelector('input, textarea, select') || buttons[0]).focus();
  });
}

export const sentenceCase = (word) => (word ? word.charAt(0) + word.slice(1).toLowerCase().replace(/_/g, ' ') : '');

export function statusBadge(status) {
  const kind = { ACTIVE: 'ok', COMPLETED: 'ok', SUCCESS: 'ok', FROZEN: 'bad', FAILED: 'bad', FAILURE: 'bad', LOCKED: 'warn', PENDING: 'warn', CLOSED: 'muted' }[status] || 'muted';
  return h('span', { class: `badge badge-${kind}` }, sentenceCase(status));
}
