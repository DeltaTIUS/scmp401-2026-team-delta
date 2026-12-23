// Dashboard charts drawn as SVG and HTML, without a chart library.

import { h, money } from './ui.js';
import { svg } from './icons.js';

const shortDate = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const compact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });

function niceTicks(min, max) {
  const span = max - min || Math.abs(max) || 100;
  const raw = span / 3;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw);
  const ticks = [];
  for (let v = Math.floor(min / step) * step; v < max + step; v += step) ticks.push(v);
  if (ticks.length < 2) ticks.push(ticks[0] + step);
  return ticks;
}

// Smooth line that never goes above or below the real points (monotone cubic).
function smoothPath(p) {
  const slope = p.slice(1).map((q, i) => (q.y - p[i].y) / (q.x - p[i].x));
  const m = p.map((_, i) => {
    if (i === 0) return slope[0];
    if (i === p.length - 1) return slope[i - 1];
    const [a, b] = [slope[i - 1], slope[i]];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  });
  return p.slice(1).reduce((d, q, i) => {
    const dx = (q.x - p[i].x) / 3;
    return `${d}C${p[i].x + dx} ${p[i].y + m[i] * dx} ${q.x - dx} ${q.y - m[i + 1] * dx} ${q.x} ${q.y}`;
  }, `M${p[0].x} ${p[0].y}`);
}

/** Area chart of the total balance. series: [{ date, value }] */
export function balanceChart(series) {
  const holder = h('div', { class: 'chart' });
  const tip = h('div', { class: 'chart-tip', hidden: true });
  let index = series.length - 1;

  function draw() {
    const W = Math.max(280, holder.clientWidth || 640);
    const H = W < 480 ? 220 : 280;
    const pad = { l: 56, r: 12, t: 12, b: 28 };
    const values = series.map((s) => s.value);
    const ticks = niceTicks(Math.min(...values), Math.max(...values));
    const [lo, hi] = [ticks[0], ticks[ticks.length - 1]];
    const x = (i) => pad.l + (i * (W - pad.l - pad.r)) / (series.length - 1);
    const y = (v) => pad.t + ((hi - v) * (H - pad.t - pad.b)) / (hi - lo);
    const points = series.map((s, i) => ({ x: x(i), y: y(s.value) }));
    const line = smoothPath(points);
    const bottom = H - pad.b;
    const labels = W < 480 ? [0, 14, 29] : [0, 7, 14, 21, 29];

    const cursor = svg('line', { class: 'chart-cursor', y1: pad.t, y2: bottom, visibility: 'hidden' });
    const dot = svg('circle', { class: 'chart-dot', r: 5, cx: points.at(-1).x, cy: points.at(-1).y });

    const show = (i) => {
      index = Math.max(0, Math.min(series.length - 1, i));
      const p = points[index];
      cursor.setAttribute('x1', p.x);
      cursor.setAttribute('x2', p.x);
      cursor.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', p.x);
      dot.setAttribute('cy', p.y);
      tip.replaceChildren(h('strong', {}, money(series[index].value)), h('span', {}, shortDate(series[index].date)));
      tip.hidden = false;
      tip.style.left = `${Math.max(56, Math.min(W - 56, p.x))}px`;
      tip.style.top = `${Math.max(0, p.y - 62)}px`;
    };
    const hide = () => {
      tip.hidden = true;
      cursor.setAttribute('visibility', 'hidden');
      dot.setAttribute('cx', points.at(-1).x);
      dot.setAttribute('cy', points.at(-1).y);
    };

    const plot = svg('svg', {
      viewBox: `0 0 ${W} ${H}`, width: W, height: H, tabindex: '0', role: 'img',
      'aria-label': `Total balance over the last ${series.length} days, from ${money(values[0])} to ${money(values.at(-1))}. Use the arrow keys to read each day.`,
    },
    svg('defs', {}, svg('linearGradient', { id: 'area-fill', x1: 0, y1: 0, x2: 0, y2: 1 },
      svg('stop', { offset: '0', class: 'area-top' }), svg('stop', { offset: '1', class: 'area-bottom' }))),
    ticks.map((t) => [
      svg('line', { class: 'chart-grid', x1: pad.l, x2: W - pad.r, y1: y(t), y2: y(t) }),
      svg('text', { class: 'chart-label', x: pad.l - 8, y: y(t) + 4, 'text-anchor': 'end' }, compact.format(t))]),
    labels.map((i) => svg('text', { class: 'chart-label', x: x(i), y: H - 8, 'text-anchor': i === 0 ? 'start' : i === 29 ? 'end' : 'middle' }, shortDate(series[i].date))),
    svg('path', { d: `${line}L${points.at(-1).x} ${bottom}L${points[0].x} ${bottom}Z`, fill: 'url(#area-fill)' }),
    svg('path', { class: 'chart-line', d: line }), cursor, dot);

    plot.addEventListener('pointermove', (e) => {
      const px = e.clientX - plot.getBoundingClientRect().left;
      show(Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (series.length - 1)));
    });
    plot.addEventListener('pointerleave', hide);
    plot.addEventListener('blur', hide);
    plot.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      show(tip.hidden ? series.length - 1 : index + step);
    });
    holder.replaceChildren(plot, tip);
  }

  // Redraw when the card changes width, so text never gets stretched.
  let width = 0;
  new ResizeObserver(() => {
    if (Math.abs(holder.clientWidth - width) < 2) return;
    width = holder.clientWidth;
    draw();
  }).observe(holder);

  return h('div', {}, holder,
    h('details', { class: 'chart-data' }, h('summary', {}, 'Show as a table'),
      h('div', { class: 'table-wrap chart-table', tabindex: '0', role: 'region', 'aria-label': 'Balance per day' },
        h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Day'), h('th', { scope: 'col', class: 'num' }, 'Total balance'))),
          h('tbody', {}, [...series].reverse().map((s) => h('tr', {}, h('td', {}, shortDate(s.date)), h('td', { class: 'num' }, money(s.value)))))))));
}

/** Money in and out this month. summary: result of monthSummary() */
export function insightBars(summary) {
  const { groups } = summary;
  const rows = [
    ['Deposits', groups.deposit, 'in'], ['Transfers received', groups.transferIn, 'in'], ['Interest', groups.interest, 'in'],
    ['Withdrawals', groups.withdrawal, 'out'], ['Transfers sent', groups.transferOut, 'out'],
  ].filter(([label, value]) => value > 0 || label !== 'Interest');
  const max = Math.max(1, ...rows.map(([, v]) => v));
  const net = summary.in - summary.out;
  return h('div', {},
    h('div', { class: 'insight-totals' },
      h('div', { class: 'total-tile total-in' }, h('span', {}, 'Money in'), h('strong', {}, money(summary.in / 100))),
      h('div', { class: 'total-tile total-out' }, h('span', {}, 'Money out'), h('strong', {}, money(summary.out / 100)))),
    h('ul', { class: 'bars' }, rows.map(([label, value, kind]) => h('li', { title: `${label}: ${money(value / 100)}` },
      h('div', { class: 'bar-text' }, h('span', {}, label), h('span', { class: 'bar-value' }, money(value / 100))),
      h('div', { class: 'bar-track', 'aria-hidden': 'true' }, value ? h('div', { class: `bar bar-${kind}`, style: `width:${Math.max(2, (value / max) * 100)}%` }) : null)))),
    h('p', { class: 'muted small insight-net' }, net === 0 ? 'Money in and out are equal this month.'
      : `${money(Math.abs(net) / 100)} ${net > 0 ? 'more came in than went out' : 'more went out than came in'} this month.`));
}
