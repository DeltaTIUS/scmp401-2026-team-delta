// Draws a link as a QR code: the authenticator setup, or a payment link. It is drawn in the browser,
// so the secret inside the link never goes to another website.

import qrcode from './vendor/qrcode.js';
import { svg } from './icons.js';

export function qrImage(text, label = 'QR code for your authenticator app') {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = '';
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) if (qr.isDark(row, col)) d += `M${col + 4} ${row + 4}h1v1h-1z`;
  }
  // Always black on white with a 4-module border: phone cameras need the contrast.
  return svg('svg', { viewBox: `0 0 ${n + 8} ${n + 8}`, class: 'qr', role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' },
    svg('rect', { width: n + 8, height: n + 8, fill: '#fff' }), svg('path', { d, fill: '#000' }));
}
