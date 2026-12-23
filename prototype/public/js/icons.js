// Line icons and the Delta Bank mark, drawn as SVG. They are decoration, so screen readers skip them.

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

const ring = (cx, cy, r) => `M${cx + r} ${cy}a${r} ${r} 0 1 1-${2 * r} 0 ${r} ${r} 0 0 1 ${2 * r} 0z`;

const PATHS = {
  home: 'M3.5 10.5 12 3.5l8.5 7V19a1.5 1.5 0 0 1-1.5 1.5h-4v-6h-6v6H5A1.5 1.5 0 0 1 3.5 19z',
  deposit: 'M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5M4.5 15.5v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3',
  withdraw: 'M12 14.5v-11M7.5 8 12 3.5 16.5 8M4.5 15.5v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3',
  transfer: 'M4 8h14.5M15 4.5 18.5 8 15 11.5M20 16H5.5M9 12.5 5.5 16 9 19.5',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4.75 6.5h.01M4.75 12h.01M4.75 17.5h.01',
  savings: `M6.5 5h11a3 3 0 0 1 3 3v7.5a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z${ring(12, 11.75, 3.2)}M12 8.55v1.2M7 18.5v2M17 18.5v2`,
  chart: 'M5 20v-8M10 20V6M15 20v-9M20 20V4',
  users: `${ring(9, 8.5, 3.5)}M3 19.5c.9-3 3.1-4.5 6-4.5s5.1 1.5 6 4.5M16 5.2a3.5 3.5 0 0 1 0 6.6M17.5 15.2c1.7.6 2.9 2 3.5 4.3`,
  audit: 'M7 3.5h7l4.5 4.5v12.5H7zM14 3.5V8h4.5M10 12.5h5.5M10 16.5h5.5',
  sliders: `M4 7h9M17 7h3M4 17h3M11 17h9${ring(15, 7, 2)}${ring(9, 17, 2)}`,
  shield: 'M12 3.5 19 6v5.5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6zM9 12l2.2 2.2L15.5 10',
  interest: `M5 19 19 5${ring(7.5, 7, 2)}${ring(16.5, 17, 2)}`,
  logout: 'M14 4.5h3.5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H14M10 8l-4 4 4 4M6 12h10',
  moon: 'M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z',
  sun: `${ring(12, 12, 4)}M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4`,
  check: 'm5 12.5 4.5 4.5L19 7.5',
  cross: 'M6 6l12 12M18 6 6 18',
  mail: 'M6 5.5h12a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 16V8A2.5 2.5 0 0 1 6 5.5zM4.5 7l7.5 6 7.5-6',
  lock: 'M7.5 10.5h9a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 5 18v-5a2.5 2.5 0 0 1 2.5-2.5zM8 10.5V8a4 4 0 0 1 8 0v2.5',
  eye: `M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z${ring(12, 12, 3)}`,
  'eye-off': 'M3.5 3.5l17 17M10.5 5.6c.5-.1 1-.1 1.5-.1 6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-2.7 3.5M6.6 6.6C4 8.3 2.5 12 2.5 12S6 18.5 12 18.5c1.8 0 3.3-.5 4.6-1.3M9.9 9.9a3 3 0 0 0 4.2 4.2',
  user: `${ring(12, 8, 4)}M4.5 20.5c1.2-3.6 4-5.5 7.5-5.5s6.3 1.9 7.5 5.5`,
  phone: 'M8 3.5h8a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5H8A1.5 1.5 0 0 1 6.5 19V5A1.5 1.5 0 0 1 8 3.5zM11 17.5h2',
  back: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  search: `${ring(11, 11, 6.5)}M16 16l4.5 4.5`,
  info: `${ring(12, 12, 9)}M12 11v5.5M12 7.5h.01`,
  alert: `${ring(12, 12, 9)}M12 7.5V13M12 16.5h.01`,
  error: `${ring(12, 12, 9)}M9 9l6 6M15 9l-6 6`,
  print: 'M7 9V3.5h10V9M7 17H5a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 5 9h14a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 19 17h-2M7 14h10v6.5H7z',
  plus: 'M12 5v14M5 12h14',
  copy: 'M10.5 8.5h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2',
  card: 'M5.5 5.5h13a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16V8a2.5 2.5 0 0 1 2.5-2.5zM3 10h18M6.5 14.5h4',
  settings: `${ring(12, 12, 3)}${ring(12, 12, 6.5)}M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1`,
  bank: 'M4 9.5 12 4.5l8 5zM6 9.5v7M10 9.5v7M14 9.5v7M18 9.5v7M4 19.5h16M5 16.5h14',
};

export const ICON_NAMES = new Set(Object.keys(PATHS));

export function icon(name, size = 20) {
  return svg('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'icon', 'aria-hidden': 'true', focusable: 'false' },
    svg('path', { d: PATHS[name] || PATHS.list }));
}

// The Delta Bank mark: a delta with a heavy base. Each copy needs its own mask id.
let markCount = 0;
export function deltaMark(size = 24) {
  const id = `delta-cut-${(markCount += 1)}`;
  return svg('svg', { viewBox: '0 0 48 48', width: size, height: size, class: 'delta', 'aria-hidden': 'true', focusable: 'false' },
    svg('defs', {}, svg('mask', { id, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 48, height: 48 },
      svg('rect', { width: 48, height: 48, fill: '#fff' }),
      svg('path', { d: 'M24 20.5 31 31.5H17z', fill: '#000', stroke: '#000', 'stroke-width': 2.2, 'stroke-linejoin': 'round' }))),
    svg('path', { d: 'M24 9.5 40.5 38.5H7.5z', mask: `url(#${id})`, fill: 'currentColor', stroke: 'currentColor', 'stroke-width': 5, 'stroke-linejoin': 'round' }));
}

// Soft triangles in the corner of the blue account cards.
export function cardFacets() {
  return svg('svg', { class: 'facets', viewBox: '0 0 340 200', preserveAspectRatio: 'xMaxYMid slice', 'aria-hidden': 'true', focusable: 'false' },
    svg('path', { d: 'M200 0 340 0 340 140z', fill: '#fff', opacity: '.07' }),
    svg('path', { d: 'M150 200 260 20 370 200z', fill: '#fff', opacity: '.06' }),
    svg('path', { d: 'M250 200 310 100 370 200z', fill: '#fff', opacity: '.08' }),
    svg('path', { d: 'M-20 200 60 70 140 200z', fill: '#000', opacity: '.06' }));
}

export const TYPE_ICONS = {
  DEPOSIT: 'deposit',
  WITHDRAWAL: 'withdraw',
  TRANSFER_INTERNAL: 'transfer',
  TRANSFER_EXTERNAL: 'transfer',
  INTEREST: 'interest',
};
