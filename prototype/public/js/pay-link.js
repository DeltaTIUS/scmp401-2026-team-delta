// A payment QR code opens #/pay/<account number>. The number is kept for this tab
// until the Transfer form uses it, because the person may have to log in first.
const KEY = 'payTo';

export function takePayLink() {
  const match = /^#\/pay\/(\d{10})$/.exec(location.hash);
  if (!match) return;
  try { sessionStorage.setItem(KEY, match[1]); } catch { /* storage blocked: the form opens empty */ }
  history.replaceState(null, '', '#/transfer');
}
export const hasPayLink = () => { try { return Boolean(sessionStorage.getItem(KEY)); } catch { return false; } };
export function usePayLink() {
  try {
    const number = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return number;
  } catch { return null; }
}
export const payLink = (accountNumber) => `${location.origin}/#/pay/${accountNumber}`;
