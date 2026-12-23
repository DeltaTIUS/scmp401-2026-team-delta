// Small line icons drawn as SVG. They are decoration, so screen readers skip them.

const NS = 'http://www.w3.org/2000/svg';

export function svg(tag, attrs = {}, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined && value !== false) el.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const PATHS = {
  home: 'M3 11l9-8 9 8M5 9.5V20h5v-6h4v6h5V9.5',
  deposit: 'M12 4v12M7 11l5 5 5-5M5 20h14',
  withdraw: 'M12 16V4M7 9l5-5 5 5M5 20h14',
  transfer: 'M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  savings: 'M4 11c0-3.5 3.5-6 8-6 1.2 0 2.4.2 3.4.6L18 4v3.300c1 .8 1.700 1.700 2 2.700h1.500v4H20c-.5 1-1.300 1.800-2.300 2.500V20h-3v-2h-5v2h-3v-3C5 15.500 4 13.500 4 11zM9 9h5',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21c0-4 3-6 7-6s7 2 7 6M16 3.500a4 4 0 0 1 0 7.500M18 15c2.500.700 4 2.500 4 6',
  shield: 'M12 3l8 3v6c0 4.500-3.200 7.800-8 9-4.800-1.200-8-4.500-8-9V6zM9 12l2 2 4-4',
  sliders: 'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4',
  interest: 'M5 19L19 5M7.500 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM16.500 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  logout: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  moon: 'M20 14.500A8.500 8.500 0 0 1 9.500 4 8.500 8.500 0 1 0 20 14.500z',
  sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.500 1.500M17.500 17.500L19 19M5 19l1.500-1.500M17.500 6.500L19 5',
  check: 'M5 12.500l4.500 4.500L19 7.500',
  cross: 'M6 6l12 12M18 6L6 18',
};

export function icon(name, size = 20) {
  return svg('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'icon', 'aria-hidden': 'true', focusable: 'false' },
    svg('path', { d: PATHS[name] || PATHS.list }));
}

export const TYPE_ICONS = {
  DEPOSIT: 'deposit',
  WITHDRAWAL: 'withdraw',
  TRANSFER_INTERNAL: 'transfer',
  TRANSFER_EXTERNAL: 'transfer',
  INTEREST: 'interest',
};
