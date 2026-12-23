'use strict';

// Money rules (SRS SR-2.x, CR-1). All amounts are integer cents so there is
// no floating point rounding: $12.34 is 1234.

const MAX_CENTS = 9999999999999; // DECIMAL(15,2) upper bound

// Parses a user amount (number or string, max 2 decimals) into cents.
// Returns null when the amount is not a valid positive money value.
function toCents(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const text = String(value).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_CENTS) return null;
  return cents;
}

const toDollars = (cents) => cents / 100;

// Money the customer can still take out of the account.
// CURRENT: balance + overdraft_limit (L_max = $500).
// SAVINGS: balance - B_min ($100), never below 0, no overdraft.
function availableCents(account, savingsMinCents) {
  if (account.account_type === 'CURRENT') return account.balance + account.overdraft_limit;
  return Math.max(0, account.balance - savingsMinCents);
}

// Checks whether amount A can leave the account. Returns null if allowed,
// otherwise an error { code, message } for the API.
function checkDebit(account, amountCents, savingsMinCents) {
  if (account.account_type === 'CURRENT') {
    if (account.balance + account.overdraft_limit < amountCents) {
      return {
        code: 'ERR_INSUFFICIENT_FUNDS',
        message: 'Amount exceeds your balance plus overdraft limit.',
      };
    }
    return null;
  }
  if (account.balance - amountCents < savingsMinCents) {
    return {
      code: 'ERR_INSUFFICIENT_FUNDS',
      message: `Savings must keep a minimum balance of $${(savingsMinCents / 100).toFixed(2)}.`,
    };
  }
  return null;
}

// Cash limit: how much can be withdrawn from one account in 24 hours. It comes on top
// of the balance rules above and does not apply to transfers.
const DAILY_WITHDRAWAL_CENTS = 200000; // $2,000.00

// Banks for the "Another bank" demo. They are made up: no real bank is contacted.
const OTHER_BANKS = ['Alpha Demo Bank', 'Beta Demo Bank', 'Gamma Demo Bank', 'Epsilon Demo Bank'];
const OTHER_BANK_ACCOUNT_RE = /^[A-Z0-9]{8,34}$/;

module.exports = {
  toCents, toDollars, availableCents, checkDebit, MAX_CENTS, DAILY_WITHDRAWAL_CENTS, OTHER_BANKS, OTHER_BANK_ACCOUNT_RE,
};
