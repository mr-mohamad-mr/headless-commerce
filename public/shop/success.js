import { ApiError, api, h, money } from './common.js';

const app = document.getElementById('app');
let saved = null;
try { saved = JSON.parse(localStorage.getItem('hc_last_order') ?? 'null'); } catch { /* ignore */ }

const TEXT = {
  pending_payment: 'Waiting for the payment confirmation…',
  paid: 'Payment received. Thank you!',
  fulfilled: 'Your order has been fulfilled.',
  cancelled: 'This order was cancelled.',
  expired: 'This order expired before it was paid.',
  refunded: 'This order was refunded.',
};

function render(order) {
  app.replaceChildren(
    h('h1', {}, `Order ${order.number}`),
    h('div', { class: 'panel' },
      h('p', { class: order.status === 'paid' || order.status === 'fulfilled' ? 'ok' : '' }, TEXT[order.status] ?? order.status),
      h('table', {}, h('tbody', {}, order.lines.map((l) => h('tr', {},
        h('td', {}, `${l.product_name}${l.title !== 'Default' ? ` (${l.title})` : ''} × ${l.quantity}`),
        h('td', { class: 'num' }, money(l.line_total, order.currency)))))),
      h('div', { class: 'totals' }, h('div', { class: 'grand' }, h('span', {}, 'Total'), h('span', {}, money(order.totals.total, order.currency)))),
      h('p', { class: 'muted' }, `A receipt goes to ${order.email}.`)),
    h('p', {}, h('a', { href: 'index.html' }, 'Continue shopping')));
}

async function poll(attempt = 0) {
  try {
    const { order } = await api('GET', `/orders/${saved.id}`, { headers: { 'x-order-token': saved.token } });
    render(order);
    // The webhook that marks the order paid is asynchronous: keep checking for ~40 s.
    if (order.status === 'pending_payment' && attempt < 20) setTimeout(() => poll(attempt + 1), 2000);
  } catch (err) {
    app.replaceChildren(h('div', { class: 'notice' }, err instanceof ApiError ? err.message : 'Something went wrong.'));
  }
}

if (!saved) app.replaceChildren(h('p', {}, 'No recent order found in this browser. '), h('a', { href: 'index.html' }, 'Back to the shop'));
else poll();
