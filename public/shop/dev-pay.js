import { api, h, money, safeNavigate } from './common.js';

const app = document.getElementById('app');
const id = new URLSearchParams(location.search).get('session') ?? '';

try {
  const s = await api('GET', `/dev/sessions/${encodeURIComponent(id)}`);
  const status = h('p', { class: 'error', role: 'status' });
  const pay = h('button', { type: 'button', onclick: async () => {
    pay.disabled = true;
    try {
      const res = await api('POST', `/dev/sessions/${encodeURIComponent(id)}/pay`);
      safeNavigate(res.redirect_url);
    } catch (e) {
      status.textContent = e.message;
      pay.disabled = false;
    }
  } }, `Pay ${money(s.totals.total, s.currency)} (simulated)`);
  app.replaceChildren(
    h('h1', {}, `Order ${s.order_number}`),
    h('div', { class: 'panel' },
      h('table', {}, h('tbody', {}, s.lines.map((l) => h('tr', {}, h('td', {}, `${l.name} × ${l.quantity}`), h('td', { class: 'num' }, money(l.line_total, s.currency)))))),
      h('div', { class: 'totals' }, h('div', { class: 'grand' }, h('span', {}, 'Total'), h('span', {}, money(s.totals.total, s.currency)))),
      s.status === 'pending_payment'
        ? h('div', { class: 'row' }, pay, h('button', { class: 'secondary', type: 'button', onclick: () => safeNavigate(s.cancel_url) }, 'Cancel'))
        : h('p', {}, `This order is ${s.status}.`),
      status));
} catch (e) {
  app.replaceChildren(h('div', { class: 'notice' }, e.message), h('a', { href: 'index.html' }, 'Back to the shop'));
}
