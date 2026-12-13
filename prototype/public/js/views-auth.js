// Public and pre-MFA screens: Log In, 2FA prompt, Register + MFA enrollment (UR-1, CR-2).

import { api, session } from './api.js';
import { h, field, showBanner, showError, clearBanners } from './ui.js';

const PASSWORD_RULES = [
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
    required: true, class: 'input input-code',
  });
}

// ---------- Log In ----------
export function loginView({ go }) {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true, class: 'input' });
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true, class: 'input' });
  const toggle = h('button', { type: 'button', class: 'btn btn-link', 'aria-pressed': 'false',
    onclick: () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      toggle.setAttribute('aria-pressed', String(show));
      toggle.textContent = show ? 'Hide password' : 'Show password';
    } }, 'Show password');
  const emailField = field({ label: 'Email (User ID)', input: email });
  const passwordField = field({ label: 'Password', input: password });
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
      session.setPendingMfa({ mfaToken: res.mfaToken, method: res.mfaMethod, email: email.value.trim() });
      go('#/mfa');
    } catch (err) {
      showError(err);
      password.value = '';
      password.focus();
    } finally {
      busy(submit, false, 'Continue');
    }
  } }, emailField, passwordField, toggle, submit);

  return h('div', { class: 'auth-layout' },
    h('section', { class: 'card auth-card', 'aria-labelledby': 'page-title' },
      h('p', { class: 'step-label' }, 'Step 1 of 2 · Password'),
      h('h1', { id: 'page-title', tabindex: '-1' }, 'Log in to SecureBank'),
      form,
      h('p', { class: 'muted center' }, 'New customer? ', h('a', { href: '#/register' }, 'Create an account'))),
    h('aside', { class: 'card demo-card', 'aria-label': 'Demo accounts' },
      h('h2', {}, 'Prototype demo logins'),
      h('ul', { class: 'plain-list' },
        h('li', {}, h('code', {}, 'sara@demo.bank'), ' / ', h('code', {}, 'Demo@1234'), ' · customer'),
        h('li', {}, h('code', {}, 'omar@demo.bank'), ' / ', h('code', {}, 'Demo@1234'), ' · customer'),
        h('li', {}, h('code', {}, 'admin@demo.bank'), ' / ', h('code', {}, 'Admin@1234'), ' · admin')),
      h('p', { class: 'muted' }, 'Test 2FA code: ', h('code', {}, '123456'), '. All data is fake.')));
}

// ---------- 2FA prompt ----------
export function mfaView({ go }) {
  const pending = session.pendingMfa;
  if (!pending) { go('#/login'); return h('div'); }

  const code = codeInput();
  const codeField = field({ label: '6-digit verification code', input: code,
    hint: pending.method === 'SMS' ? 'We sent a code to your registered phone.' : 'Open your authenticator app and enter the current code.' });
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
      wrong += 1;
      if (wrong >= 3 || err.code === 'ERR_SESSION_EXPIRED' || err.code === 'ERR_UNAUTHORIZED') {
        session.clear();
        go('#/login');
        showBanner('error', 'Too many wrong or expired codes. Please log in again.', 'ERR_INVALID_MFA');
        return;
      }
      showError(err);
      code.value = '';
      code.focus();
    } finally {
      busy(submit, false, 'Verify and log in');
    }
  } }, codeField, submit);

  return h('div', { class: 'auth-layout' },
    h('section', { class: 'card auth-card', 'aria-labelledby': 'page-title' },
      h('p', { class: 'step-label' }, 'Step 2 of 2 · Verification'),
      h('h1', { id: 'page-title', tabindex: '-1' }, 'Two-factor verification'),
      h('p', {}, 'Signed in as ', h('strong', {}, pending.email), '. No account data is shown until the code is verified.'),
      form,
      h('p', { class: 'muted' }, 'Prototype: the test code is ', h('code', {}, '123456'), '. You have 3 tries; the code expires after 5 minutes.'),
      h('p', { class: 'center' }, h('a', { href: '#/login', onclick: () => session.clear() }, 'Cancel and start again'))));
}

// ---------- Register + MFA enrollment ----------
export function registerView({ go }) {
  const container = h('section', { class: 'card auth-card auth-card-wide', 'aria-labelledby': 'page-title' });

  const fullName = h('input', { type: 'text', autocomplete: 'name', required: true, class: 'input' });
  const email = h('input', { type: 'email', autocomplete: 'email', required: true, class: 'input' });
  const phone = h('input', { type: 'tel', autocomplete: 'tel', required: true, class: 'input', placeholder: '+9647501234567' });
  const password = h('input', { type: 'password', autocomplete: 'new-password', required: true, class: 'input' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password', required: true, class: 'input' });
  const fields = {
    fullName: field({ label: 'Full name', input: fullName }),
    email: field({ label: 'Email (this is your User ID)', input: email }),
    phone: field({ label: 'Mobile phone', input: phone, hint: 'International format, used for SMS codes.' }),
    password: field({ label: 'Password', input: password }),
    confirm: field({ label: 'Confirm password', input: confirm }),
  };

  const ruleItems = PASSWORD_RULES.map(([, text]) => h('li', { class: 'rule' }, text));
  const ruleList = h('ul', { class: 'rules', 'aria-label': 'Password rules' }, ruleItems);
  password.addEventListener('input', () => {
    PASSWORD_RULES.forEach(([re], i) => {
      const met = re.test(password.value);
      ruleItems[i].classList.toggle('met', met);
      ruleItems[i].setAttribute('aria-label', `${PASSWORD_RULES[i][1]}: ${met ? 'done' : 'not yet'}`);
    });
  });

  const methodTotp = h('input', { type: 'radio', name: 'mfa', value: 'TOTP', id: 'mfa-totp', checked: true });
  const methodSms = h('input', { type: 'radio', name: 'mfa', value: 'SMS', id: 'mfa-sms' });
  const methods = h('fieldset', { class: 'fieldset' },
    h('legend', {}, 'Second factor'),
    h('div', { class: 'radio' }, methodTotp, h('label', { for: 'mfa-totp' }, 'Authenticator app (TOTP), recommended')),
    h('div', { class: 'radio' }, methodSms, h('label', { for: 'mfa-sms' }, 'SMS code to my phone')));

  const submit = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Create account');

  const form = h('form', { class: 'grid grid-form', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    clearBanners();
    const errors = {
      fullName: fullName.value.trim().length >= 2 ? '' : 'Enter your full name.',
      email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim()) ? '' : 'Enter a valid email address.',
      phone: /^\+?[0-9]{8,15}$/.test(phone.value.trim()) ? '' : 'Enter 8 to 15 digits, optionally starting with +.',
      password: PASSWORD_RULES.every(([re]) => re.test(password.value)) ? '' : 'The password does not meet every rule below.',
      confirm: confirm.value === password.value && confirm.value ? '' : 'The passwords do not match.',
    };
    Object.entries(errors).forEach(([k, msg]) => fields[k].setError(msg));
    const firstBad = Object.keys(errors).find((k) => errors[k]);
    if (firstBad) {
      showBanner('error', 'Please fix the highlighted fields.', 'ERR_VALIDATION');
      fields[firstBad].querySelector('input').focus();
      return;
    }
    busy(submit, true, 'Creating…');
    try {
      const res = await api.register({
        fullName: fullName.value.trim(), email: email.value.trim(), phone: phone.value.trim(),
        password: password.value, mfaMethod: methodSms.checked ? 'SMS' : 'TOTP',
      });
      showEnrollment(res);
    } catch (err) {
      showError(err);
    } finally {
      busy(submit, false, 'Create account');
    }
  } },
  h('div', { class: 'col-12' }, fields.fullName),
  h('div', { class: 'col-6' }, fields.email),
  h('div', { class: 'col-6' }, fields.phone),
  h('div', { class: 'col-6' }, fields.password, ruleList),
  h('div', { class: 'col-6' }, fields.confirm),
  h('div', { class: 'col-12' }, methods),
  h('div', { class: 'col-12' }, submit));

  function showEnrollment(res) {
    const code = codeInput();
    const codeField = field({ label: 'Enter the 6-digit code to confirm', input: code });
    const verify = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Confirm and open my dashboard');
    const secret = res.mfaSetup.secret ?? new URLSearchParams((res.mfaSetup.otpauthUri || '').split('?')[1] || '').get('secret') ?? '';
    const setup = res.mfaSetup.method === 'TOTP' && secret
      ? [h('p', {}, 'Add this key to your authenticator app (Google Authenticator, Microsoft Authenticator…):'),
        h('p', { class: 'secret', 'aria-label': `Secret key ${secret.split('').join(' ')}` },
          secret.match(/.{1,4}/g).join(' ')),
        h('details', {}, h('summary', {}, 'Show the setup link (otpauth URI)'), h('code', { class: 'uri' }, res.mfaSetup.otpauthUri))]
      : [h('p', {}, res.mfaSetup.phone ? `We sent a code by SMS to ${res.mfaSetup.phone}.` : 'We sent a code by SMS to your mobile number. (Prototype: use 123456.)')];

    container.replaceChildren(
      h('p', { class: 'step-label' }, 'Step 2 of 2 · Second factor'),
      h('h1', { id: 'page-title', tabindex: '-1' }, 'Set up two-factor verification'),
      ...setup,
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
          showError(err);
          code.value = '';
          code.focus();
        } finally {
          busy(verify, false, 'Confirm and open my dashboard');
        }
      } }, codeField, verify),
      h('p', { class: 'muted' }, 'Prototype: the test code is ', h('code', {}, '123456'), '.'));
    container.querySelector('h1').focus();
  }

  container.append(
    h('p', { class: 'step-label' }, 'Step 1 of 2 · Your details'),
    h('h1', { id: 'page-title', tabindex: '-1' }, 'Create your SecureBank account'),
    form,
    h('p', { class: 'muted' }, 'Already a customer? ', h('a', { href: '#/login' }, 'Log in')));
  return h('div', { class: 'auth-layout auth-layout-single' }, container);
}
