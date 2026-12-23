// My card (virtual card and the QR code to receive money) and Settings (name, password).

import { api, session } from './api.js';
import { h, field, formatAccountNumber, copyButton, showBanner, showError, clearBanners } from './ui.js';
import { icon, cardFacets, deltaMark } from './icons.js';
import { qrImage } from './qr.js';
import { payLink } from './pay-link.js';
import { PASSWORD_RULES } from './views-auth.js';

const ignoreExpired = (err) => { if (err.code !== 'ERR_SESSION_EXPIRED') showError(err); };
const header = (title, subtitle, name) => h('header', { class: 'page-header' },
  h('span', { class: 'icon-tile' }, icon(name, 24)),
  h('div', {}, h('h1', { id: 'page-title', tabindex: '-1' }, title), h('p', { class: 'muted' }, subtitle)));

// ---------- My card ----------
export function cardView() {
  const slot = h('div', {}, h('p', { class: 'muted' }, 'Loading your card…'));

  api.myCard().then((card) => {
    const cvc = h('dd', { class: 'card-cvc' }, '•••');
    const toggle = h('button', { type: 'button', class: 'btn btn-secondary', 'aria-pressed': 'false', onclick: () => {
      const show = toggle.getAttribute('aria-pressed') === 'false';
      toggle.setAttribute('aria-pressed', String(show));
      cvc.textContent = show ? card.cvc : '•••';
      toggle.replaceChildren(icon(show ? 'eye-off' : 'eye'), show ? 'Hide CVC' : 'Show CVC');
    } }, icon('eye'), 'Show CVC');

    slot.replaceChildren(h('div', { class: 'card-page' },
      h('section', { class: 'stack', 'aria-label': 'Card details' },
        h('div', { class: 'account-card bank-card' }, cardFacets(),
          h('div', { class: 'account-top' }, h('span', { class: 'card-chip', 'aria-hidden': 'true' }), deltaMark(34)),
          h('p', { class: 'bank-card-number' }, h('span', { class: 'sr-only' }, 'Card number '), card.number.replace(/(.{4})(?=.)/g, '$1 ')),
          h('dl', { class: 'card-facts' },
            h('div', { class: 'grow' }, h('dt', {}, 'Name'), h('dd', {}, card.holder)),
            h('div', {}, h('dt', {}, 'Expires'), h('dd', {}, card.expires)),
            h('div', {}, h('dt', {}, 'CVC'), cvc))),
        h('div', { class: 'actions' }, toggle, copyButton(card.number, 'Copy card number', { text: true })),
        h('p', { class: 'muted small' }, 'This is a demo card for your Current account. It cannot be used in shops.')),
      h('section', { class: 'card receive', 'aria-labelledby': 'receive-title' },
        h('h2', { id: 'receive-title' }, 'Receive money'),
        h('p', { class: 'muted' }, 'Another customer can scan this code to send money to you.'),
        qrImage(payLink(card.accountNumber), 'QR code to send money to your account'),
        h('p', { class: 'receive-number' }, h('span', { class: 'sr-only' }, 'Account number '), formatAccountNumber(card.accountNumber)),
        copyButton(card.accountNumber, 'Copy account number', { text: true }))));
  }).catch(ignoreExpired);

  return h('div', { class: 'stack-lg' }, header('My card', 'Your card details, and a QR code to receive money.', 'card'), slot);
}

// ---------- Settings ----------
export function settingsView({ refreshChrome }) {
  const name = h('input', { type: 'text', class: 'input', maxlength: '100', autocomplete: 'name', value: session.user.fullName });
  const nameField = field({ label: 'Full name', input: name, lead: 'user' });
  const saveName = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save name');
  const contact = h('dl', { class: 'facts' });
  api.me().then((me) => contact.replaceChildren(
    h('dt', {}, 'Email'), h('dd', {}, me.email), h('dt', {}, 'Mobile phone'), h('dd', {}, me.phone))).catch(ignoreExpired);

  const nameForm = h('form', { class: 'card stack', novalidate: true, 'aria-labelledby': 'profile-title', onsubmit: async (e) => {
    e.preventDefault();
    clearBanners();
    nameField.setError('');
    if (name.value.trim().length < 2) { nameField.setError('Enter your full name.'); name.focus(); return; }
    saveName.disabled = true;
    try {
      const me = await api.changeName(name.value);
      session.user.fullName = me.fullName;
      name.value = me.fullName;
      refreshChrome();
      showBanner('success', 'Your name is changed.');
    } catch (err) {
      if (err.code === 'ERR_VALIDATION') { nameField.setError(err.message); name.focus(); } else ignoreExpired(err);
    } finally { saveName.disabled = false; }
  } }, h('h2', { id: 'profile-title' }, 'Profile'), nameField, contact, h('div', { class: 'actions' }, saveName));

  const secret = (autocomplete) => h('input', { type: 'password', class: 'input', autocomplete, maxlength: '72' });
  const current = secret('current-password');
  const next = secret('new-password');
  const again = secret('new-password');
  const code = h('input', { type: 'text', inputmode: 'numeric', maxlength: '6', class: 'input', autocomplete: 'one-time-code', placeholder: '000000' });
  const fields = {
    current: field({ label: 'Current password', input: current, lead: 'lock' }),
    next: field({ label: 'New password', input: next, lead: 'lock', hint: 'At least 8 characters, with upper and lower case letters, a number and a symbol.' }),
    again: field({ label: 'New password again', input: again, lead: 'lock' }),
    code: field({ label: '6-digit code from your authenticator app', input: code, lead: 'shield' }),
  };
  const savePassword = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Change password');
  const passwordForm = h('form', { class: 'card stack', novalidate: true, 'aria-labelledby': 'password-title', onsubmit: async (e) => {
    e.preventDefault();
    clearBanners();
    const failed = PASSWORD_RULES.find(([rule]) => !rule.test(next.value));
    const errors = {
      current: current.value ? '' : 'Enter your current password.',
      next: failed ? `Still missing: ${failed[1].toLowerCase()}.` : '',
      again: again.value === next.value ? '' : 'The two new passwords are not the same.',
      code: /^\d{6}$/.test(code.value) ? '' : 'Enter the 6 digits.',
    };
    Object.entries(errors).forEach(([k, message]) => fields[k].setError(message));
    const first = Object.keys(errors).find((k) => errors[k]);
    if (first) { fields[first].querySelector('input').focus(); return; }
    savePassword.disabled = true;
    try {
      await api.changePassword({ currentPassword: current.value, newPassword: next.value, code: code.value });
      [current, next, again].forEach((el) => { el.value = ''; });
      showBanner('success', 'Your password is changed. Use the new one the next time you log in.');
    } catch (err) {
      ignoreExpired(err);
    } finally {
      code.value = '';
      savePassword.disabled = false;
    }
  } }, h('h2', { id: 'password-title' }, 'Password'), fields.current, fields.next, fields.again, fields.code, h('div', { class: 'actions' }, savePassword));

  return h('div', { class: 'stack-lg' }, header('Settings', 'Change your name or your password.', 'settings'),
    h('div', { class: 'settings-page' }, nameForm, passwordForm));
}
