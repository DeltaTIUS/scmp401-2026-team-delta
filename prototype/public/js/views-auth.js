// Public and pre-MFA screens: Log In, 2FA prompt, Register + MFA enrollment (UR-1, CR-2).

import { api, session } from './api.js';
import { h, field, showBanner, showError, clearBanners } from './ui.js';
import { icon, svg } from './icons.js';
import { qrImage } from './qr.js';


export const PASSWORD_RULES = [
  [/.{8,}/, 'At least 8 characters'],
  [/[A-Z]/, 'An upper-case letter'],
  [/[a-z]/, 'A lower-case letter'],
  [/\d/, 'A number'],
  [/[^A-Za-z0-9]/, 'A symbol, for example @ or #'],
];

function busy(button, isBusy, label) {
  button.disabled = isBusy;
  button.setAttribute('aria-busy', String(isBusy));
  if (label) button.textContent = label;
}

function codeInput() {
  return h('input', {
    type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', pattern: '[0-9]{6}',
    required: true, class: 'input input-code', placeholder: '000000',
  });
}

// Two short bars that show where the person is in the two-step flow.
function steps(current, name) {
  return h('div', { class: 'steps' },
    h('span', { class: 'steps-bar', 'aria-hidden': 'true' }, [1, 2].map((n) => h('i', { class: n <= current ? 'on' : '' }))),
    h('span', { class: 'steps-text' }, `Step ${current} of 2: ${name}`));
}

function authCard(...children) {
  return h('section', { class: 'auth-card', 'aria-labelledby': 'page-title' }, ...children);
}

// A ring that empties as the current authenticator code gets older (codes change every 30 seconds).
function codeClock(registerTimer) {
  const C = 2 * Math.PI * 15;
  const arc = svg('circle', { cx: 18, cy: 18, r: 15, class: 'clock-arc', 'stroke-dasharray': C.toFixed(1), transform: 'rotate(-90 18 18)' });
  const text = h('span', {});
  const tick = () => {
    const left = 30 - (Math.floor(Date.now() / 1000) % 30);
    arc.setAttribute('stroke-dashoffset', (C * (1 - left / 30)).toFixed(1));
    text.textContent = `The code in your app changes in ${left} second${left === 1 ? '' : 's'}. You have 3 tries.`;
  };
  tick();
  if (registerTimer) registerTimer(setInterval(tick, 1000));
  return h('div', { class: 'code-clock' },
    svg('svg', { viewBox: '0 0 36 36', width: 36, height: 36, 'aria-hidden': 'true', focusable: 'false' },
      svg('circle', { cx: 18, cy: 18, r: 15, class: 'clock-track' }), arc),
    text);
}

// ---------- Log In ----------
export function loginView({ go }) {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true, class: 'input', placeholder: 'you@example.com' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true, class: 'input' });
  const toggle = h('button', { type: 'button', class: 'input-button', 'aria-pressed': 'false', 'aria-label': 'Show password', title: 'Show password',
    onclick: () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      toggle.setAttribute('aria-pressed', String(show));
      const label = show ? 'Hide password' : 'Show password';
      toggle.setAttribute('aria-label', label);
      toggle.title = label;
      toggle.replaceChildren(icon(show ? 'eye-off' : 'eye'));
    } }, icon('eye'));
  const emailField = field({ label: 'Email', input: email, lead: 'mail' });
  const passwordField = field({ label: 'Password', input: password, lead: 'lock', trail: toggle });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Continue');

  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    clearBanners();
    emailField.setError(email.value.trim() ? '' : 'Enter your email.');
    passwordField.setError(password.value ? '' : 'Enter your password.');
    if (!email.value.trim()) return email.focus();
    if (!password.value) return password.focus();
    busy(submit, true, 'Checking…');
    try {
      const res = await api.login(email.value.trim(), password.value);
      if (res.mfaSetup) { showEnrollment(card, res, go); return; }
      session.setPendingMfa({ mfaToken: res.mfaToken, method: res.mfaMethod, email: email.value.trim() });
      go('#/mfa');
    } catch (err) {
      showError(err);
      password.value = '';
      password.focus();
    } finally {
      busy(submit, false, 'Continue');
    }
  } }, emailField, passwordField, submit);

  const card = authCard(
    steps(1, 'password'),
    h('h1', { id: 'page-title', tabindex: '-1' }, 'Welcome back'),
    h('p', { class: 'lead' }, 'Log in with your email and password. Next, we ask for the code from your authenticator app.'),
    form,
    h('p', { class: 'auth-switch' }, 'New to Delta Bank? ', h('a', { href: '#/register' }, 'Create an account')));
  return card;
}

// ---------- 2FA prompt ----------
export function mfaView({ go, registerTimer }) {
  const pending = session.pendingMfa;
  if (!pending) { go('#/login'); return h('div'); }

  const code = codeInput();
  const codeField = field({ label: '6-digit code', input: code,
    hint: pending.method === 'SMS' ? 'We sent a code to your registered phone.' : null });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Verify and log in');
  let wrong = 0;

  const form = h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    clearBanners();
    if (!/^\d{6}$/.test(code.value)) {
      codeField.setError('The code has 6 digits.');
      return code.focus();
    }
    codeField.setError('');
    busy(submit, true, 'Verifying…');
    try {
      const res = await api.verifyMfa(pending.mfaToken, code.value);
      session.start(res);
      go({ CUSTOMER: '#/dashboard', ADMIN: '#/admin/users', AUDITOR: '#/admin/audit' }[res.user.role] || '#/login');
    } catch (err) {
      if (err.code !== 'ERR_CODE_USED') wrong += 1;
      if (wrong >= 3 || err.code === 'ERR_SESSION_EXPIRED' || err.code === 'ERR_UNAUTHORIZED') {
        session.clear();
        go('#/login');
        showBanner('error', 'Too many wrong or expired codes. Please log in again.', 'ERR_INVALID_MFA');
        return;
      }
      code.value = '';
      if (['ERR_INVALID_MFA', 'ERR_CODE_USED'].includes(err.code)) codeField.fail(err.message); else showError(err);
    } finally {
      busy(submit, false, 'Verify and log in');
    }
  } }, codeField, pending.method === 'SMS' ? null : codeClock(registerTimer), submit);

  return authCard(
    steps(2, 'code'),
    h('span', { class: 'icon-tile' }, icon('shield', 26)),
    h('h1', { id: 'page-title', tabindex: '-1' }, 'Enter your code'),
    h('p', { class: 'lead' }, 'Signed in as ', h('strong', {}, pending.email),
      '. Open your authenticator app and type the current 6-digit code. Nothing from your accounts is shown before that.'),
    form,
    h('p', { class: 'auth-switch' }, h('a', { href: '#/login', onclick: () => session.clear() }, 'Cancel and start again')));
}

// ---------- Register + MFA enrollment ----------
// ---------- Authenticator setup: after sign-up, or at login when it was not finished ----------
function showEnrollment(container, res, go) {
  container.classList.add('auth-card-wide');
  const code = codeInput();
  const codeField = field({ label: 'Type the 6-digit code from the app', input: code });
  const verify = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Confirm and open my dashboard');
  const secret = res.mfaSetup.secret ?? new URLSearchParams((res.mfaSetup.otpauthUri || '').split('?')[1] || '').get('secret') ?? '';
  const setup = res.mfaSetup.method === 'TOTP' && secret
    ? h('div', { class: 'enroll' },
      h('div', { class: 'enroll-qr' }, qrImage(res.mfaSetup.otpauthUri)),
      h('div', { class: 'enroll-text' },
        h('p', {}, 'Open Google Authenticator or Microsoft Authenticator and scan this code.'),
        h('p', { class: 'muted small' }, 'Cannot scan it? Type this key into the app instead:'),
        h('p', { class: 'secret', 'aria-label': `Secret key ${secret.split('').join(' ')}` },
          secret.match(/.{1,4}/g).join(' '))))
    : h('p', {}, res.mfaSetup.phone ? `We sent a code by SMS to ${res.mfaSetup.phone}.` : 'We sent a code by SMS to your mobile number.');

  container.replaceChildren(
    steps(2, 'authenticator app'),
    h('h1', { id: 'page-title', tabindex: '-1' }, 'Set up your authenticator app'),
    h('p', { class: 'lead' }, 'Every login asks for a code from this app, so only you can open your account.'),
    setup,
    h('form', { class: 'stack', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      clearBanners();
      if (!/^\d{6}$/.test(code.value)) { codeField.setError('The code has 6 digits.'); return code.focus(); }
      codeField.setError('');
      busy(verify, true, 'Verifying…');
      try {
        const done = await api.verifyEnrollment(res.mfaToken, code.value);
        session.start(done);
        go('#/dashboard');
        showBanner('success', 'Your account is ready. A Current account has been opened for you.');
      } catch (err) {
        if (err.code === 'ERR_SESSION_EXPIRED') { // too many wrong codes, or more than 5 minutes
          go('#/login');
          showBanner('error', err.message);
          return;
        }
        code.value = '';
        if (['ERR_INVALID_MFA', 'ERR_CODE_USED'].includes(err.code)) codeField.fail(err.message); else showError(err);
      } finally {
        busy(verify, false, 'Confirm and open my dashboard');
      }
    } }, codeField, verify));
  container.querySelector('h1').focus();
}

export function registerView({ go }) {
  const container = authCard();
  container.classList.add('auth-card-wide');

  const fullName = h('input', { type: 'text', autocomplete: 'name', required: true, class: 'input' });
  const email = h('input', { type: 'email', autocomplete: 'email', required: true, class: 'input' });
  const phone = h('input', { type: 'tel', autocomplete: 'tel', required: true, class: 'input', placeholder: '+9647501234567' });
  const password = h('input', { type: 'password', autocomplete: 'new-password', required: true, class: 'input' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password', required: true, class: 'input' });
  const fields = {
    fullName: field({ label: 'Full name', input: fullName, lead: 'user' }),
    email: field({ label: 'Email (this is your User ID)', input: email, lead: 'mail' }),
    phone: field({ label: 'Mobile phone', input: phone, lead: 'phone', hint: 'International format.' }),
    password: field({ label: 'Password', input: password, lead: 'lock' }),
    confirm: field({ label: 'Confirm password', input: confirm, lead: 'lock' }),
  };

  const ruleItems = PASSWORD_RULES.map(([, text]) => h('li', { class: 'rule' }, h('span', { class: 'rule-mark' }, icon('check', 14)), text));
  const ruleList = h('ul', { class: 'rules', 'aria-label': 'Password rules' }, ruleItems);
  password.addEventListener('input', () => {
    PASSWORD_RULES.forEach(([re], i) => {
      const met = re.test(password.value);
      ruleItems[i].classList.toggle('met', met);
      ruleItems[i].setAttribute('aria-label', `${PASSWORD_RULES[i][1]}: ${met ? 'done' : 'not yet'}`);
    });
  });

  const submit = h('button', { type: 'submit', class: 'btn btn-primary btn-block' }, 'Create account');

  const form = h('form', { class: 'grid grid-form', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    clearBanners();
    const errors = {
      fullName: /^[\p{L}\p{M}][\p{L}\p{M} .'’-]+$/u.test(fullName.value.trim()) ? '' : 'Enter your full name, letters only.',
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim()) ? '' : 'Enter a valid email address.',
      phone: /^\+?[0-9]{8,15}$/.test(phone.value.trim()) ? '' : 'Enter 8 to 15 digits, optionally starting with +.',
      password: PASSWORD_RULES.every(([re]) => re.test(password.value)) ? '' : 'The password does not meet every rule below.',
      confirm: confirm.value === password.value && confirm.value ? '' : 'The passwords do not match.',
    };
    Object.entries(errors).forEach(([k, msg]) => fields[k].setError(msg));
    const firstBad = Object.keys(errors).find((k) => errors[k]);
    if (firstBad) {
      fields[firstBad].fail(errors[firstBad]);
      return;
    }
    busy(submit, true, 'Creating…');
    try {
      const res = await api.register({
        fullName: fullName.value.trim(), email: email.value.trim(), phone: phone.value.trim(),
        password: password.value, mfaMethod: 'TOTP',
      });
      showEnrollment(container, res, go);
    } catch (err) {
      const about = { ERR_EMAIL_TAKEN: 'email', ERR_PHONE_TAKEN: 'phone', ERR_WEAK_PASSWORD: 'password' }[err.code];
      if (about) fields[about].fail(err.message); else showError(err);
    } finally {
      busy(submit, false, 'Create account');
    }
  } },
  h('div', { class: 'col-12' }, fields.fullName),
  h('div', { class: 'col-6' }, fields.email),
  h('div', { class: 'col-6' }, fields.phone),
  h('div', { class: 'col-6' }, fields.password, ruleList),
  h('div', { class: 'col-6' }, fields.confirm),
  h('div', { class: 'col-12' }, submit));

  container.append(
    steps(1, 'your details'),
    h('h1', { id: 'page-title', tabindex: '-1' }, 'Create your Delta Bank account'),
    h('p', { class: 'lead' }, 'It takes a minute. A Current account is opened for you straight away.'),
    form,
    h('p', { class: 'auth-switch' }, 'Already a customer? ', h('a', { href: '#/login' }, 'Log in')));
  return container;
}
