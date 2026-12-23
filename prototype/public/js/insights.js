// Sums for the dashboard chart and the spending insights. Everything is worked
// out from the transaction history, in whole cents so no rounding error appears.

export const cents = (n) => Math.round(Number(n) * 100);

const DAY_MS = 24 * 60 * 60 * 1000;
export const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// How one row changes the customer's total money. Moves between own accounts
// change nothing, and refused attempts moved no money.
export function effect(t) {
  if (t.status !== 'COMPLETED' || t.direction === 'INTERNAL') return 0;
  return t.direction === 'OUT' ? -cents(t.amount) : cents(t.amount);
}

// Total balance at the end of each of the last `days` days, worked backwards from today.
export function balanceSeries(accounts, items, days = 30, now = new Date()) {
  const byDay = new Map();
  for (const t of items) {
    const key = dayKey(new Date(t.createdAt));
    byDay.set(key, (byDay.get(key) || 0) + effect(t));
  }
  let balance = accounts.reduce((sum, a) => sum + cents(a.balance), 0);
  const noon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).getTime();
  const series = [];
  for (let i = 0; i < days; i += 1) {
    const date = new Date(noon - i * DAY_MS);
    series.unshift({ date, value: balance / 100 });
    balance -= byDay.get(dayKey(date)) || 0;
  }
  return series;
}

// Money in and money out this month, by type.
export function monthSummary(items, now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const sums = { in: 0, out: 0, groups: { transferIn: 0, deposit: 0, interest: 0, transferOut: 0, withdrawal: 0 } };
  for (const t of items) {
    const change = effect(t);
    if (!change || new Date(t.createdAt) < start) continue;
    const size = Math.abs(change);
    sums[change > 0 ? 'in' : 'out'] += size;
    if (t.type === 'DEPOSIT') sums.groups.deposit += size;
    else if (t.type === 'WITHDRAWAL') sums.groups.withdrawal += size;
    else if (t.type === 'INTEREST') sums.groups.interest += size;
    else sums.groups[change > 0 ? 'transferIn' : 'transferOut'] += size;
  }
  return sums;
}
