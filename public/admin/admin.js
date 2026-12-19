import { ApiError, api as rawApi, digits, h, money } from './common.js';

const root = document.getElementById('root');
const session = {
  get token() { return sessionStorage.getItem('hc_admin_token'); },
  set token(v) { v ? sessionStorage.setItem('hc_admin_token', v) : sessionStorage.removeItem('hc_admin_token'); },
  get email() { return sessionStorage.getItem('hc_admin_email') ?? ''; },
  set email(v) { v ? sessionStorage.setItem('hc_admin_email', v) : sessionStorage.removeItem('hc_admin_email'); },
};

class SignedOut extends Error {}

/** Authenticated call; a 401 anywhere drops the session and shows the login screen. */
async function api(method, path, body) {
  try {
    return await rawApi(method, path, { body, headers: { authorization: `Bearer ${session.token}` } });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      session.token = null;
      throw new SignedOut();
    }
    throw err;
  }
}

let currency = 'usd';
const fmt = (n) => money(n, currency);
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const badge = (s) => h('span', { class: `badge ${s}` }, String(s).replace('_', ' '));
const toMinor = (text) => {
  const t = String(text).trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Math.round(Number(t) * 10 ** digits(currency));
  return Number.isSafeInteger(n) ? n : null;
};
const fromMinor = (n) => (n / 10 ** digits(currency)).toFixed(digits(currency));

function flash(kind, text) {
  const box = h('div', { class: kind === 'ok' ? 'success' : 'notice', role: kind === 'ok' ? 'status' : 'alert' }, text);
  document.getElementById('flash')?.replaceChildren(box);
}

// ---------------------------------------------------------------- login + shell

function loginView() {
  const email = h('input', { type: 'email', required: true, autocomplete: 'username', 'aria-label': 'Email' });
  const pw = h('input', { type: 'password', required: true, autocomplete: 'current-password', 'aria-label': 'Password' });
  const msg = h('p', { class: 'error', role: 'alert' });
  const form = h('form', { class: 'card login', onsubmit: async (e) => {
    e.preventDefault();
    msg.textContent = '';
    try {
      const res = await rawApi('POST', '/auth/login', { body: { email: email.value, password: pw.value } });
      if (res.user.role !== 'admin') throw new Error('This account is not an administrator.');
      session.token = res.access_token;
      session.email = res.user.email;
      route();
    } catch (err) {
      msg.textContent = err.message;
    }
  } },
  h('h1', {}, 'Admin sign in'),
  h('label', {}, 'Email', email), h('label', {}, 'Password', pw),
  h('p', {}, h('button', { type: 'submit' }, 'Sign in')), msg);
  root.replaceChildren(h('main', { class: 'login-page' }, form));
}

const NAV = [['#/', 'Dashboard'], ['#/products', 'Products'], ['#/orders', 'Orders'], ['#/categories', 'Categories']];

function shell(active, content) {
  root.replaceChildren(h('div', { class: 'layout' },
    h('aside', {}, h('h2', {}, 'Admin'),
      h('nav', { 'aria-label': 'Admin sections' },
        NAV.map(([href, label]) => h('a', { href, class: active === href ? 'active' : '', 'aria-current': active === href ? 'page' : null }, label))),
      h('div', { class: 'who' }, session.email),
      h('a', { href: '#/', onclick: (e) => { e.preventDefault(); session.token = null; session.email = null; loginView(); } }, 'Sign out')),
    h('main', {}, h('div', { id: 'flash' }), content)));
}

// ---------------------------------------------------------------- dashboard

async function dashboard() {
  const s = await api('GET', '/admin/stats');
  currency = s.currency;
  const stat = (label, value) => h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, label));
  const low = s.low_stock.variants;
  shell('#/', [
    h('h1', {}, 'Dashboard'),
    h('div', { class: 'cards' },
      stat('Revenue, last 7 days', `${fmt(s.revenue.last_7_days.amount)} (${s.revenue.last_7_days.orders} orders)`),
      stat('Revenue, last 30 days', `${fmt(s.revenue.last_30_days.amount)} (${s.revenue.last_30_days.orders} orders)`),
      stat('Orders needing attention', String(s.orders_needing_attention)),
      stat(`Low stock (≤ ${s.low_stock.threshold})`, String(s.low_stock.total))),
    h('h2', {}, 'Orders by status'),
    h('div', { class: 'cards' }, Object.entries(s.orders_by_status).map(([k, n]) =>
      h('a', { class: 'stat', href: `#/orders?status=${k}`, style: 'text-decoration:none;color:inherit' }, h('b', {}, String(n)), h('span', {}, k.replace('_', ' '))))),
    h('h2', {}, 'Low stock'),
    low.length === 0 ? h('p', { class: 'muted' }, 'Nothing is running low.') : h('table', {},
      h('thead', {}, h('tr', {}, ['Product', 'SKU', 'Variant', 'Available', 'On hand', 'Reserved'].map((t, i) => h('th', { class: i > 2 ? 'num' : '' }, t)))),
      h('tbody', {}, low.map((v) => h('tr', { class: 'click', onclick: () => { location.hash = `#/products/${v.product_id}`; } },
        h('td', {}, h('a', { href: `#/products/${v.product_id}` }, v.product_name)), h('td', {}, v.sku), h('td', {}, v.title),
        h('td', { class: `num ${v.available === 0 ? 'error' : ''}` }, String(v.available)), h('td', { class: 'num' }, String(v.stock_on_hand)), h('td', { class: 'num' }, String(v.stock_reserved)))))),
    low.length < s.low_stock.total ? h('p', { class: 'muted' }, `Showing ${low.length} of ${s.low_stock.total}.`) : null,
  ]);
}

// ---------------------------------------------------------------- products

async function productList(query) {
  const q = query.get('q') ?? '';
  const status = query.get('status') ?? '';
  const body = h('tbody');
  const more = h('button', { class: 'secondary', type: 'button' }, 'Load more');
  let cursor = null;
  const load = async (reset) => {
    const qs = new URLSearchParams({ limit: '25' });
    if (q) qs.set('q', q);
    if (status) qs.set('status', status);
    if (!reset && cursor) qs.set('cursor', cursor);
    const page = await api('GET', `/admin/products?${qs}`);
    if (reset) body.replaceChildren();
    for (const p of page.data) {
      const avail = p.variants.reduce((n, v) => n + (v.is_active ? v.available_quantity : 0), 0);
      const range = p.price_range ? (p.price_range.min === p.price_range.max ? fmt(p.price_range.min) : `${fmt(p.price_range.min)} – ${fmt(p.price_range.max)}`) : '—';
      body.append(h('tr', { class: 'click', onclick: () => { location.hash = `#/products/${p.id}`; } },
        h('td', {}, h('a', { href: `#/products/${p.id}` }, p.name)), h('td', {}, badge(p.status)), h('td', {}, p.category?.name ?? '—'),
        h('td', { class: 'num' }, String(p.variants.length)), h('td', { class: 'num' }, range), h('td', { class: 'num' }, String(avail))));
    }
    if (reset && page.data.length === 0) body.append(h('tr', {}, h('td', { colspan: 6, class: 'muted' }, 'No products found.')));
    cursor = page.next_cursor;
    more.hidden = !cursor;
  };
  more.addEventListener('click', () => load(false).catch(showError));
  const search = h('input', { type: 'search', value: q, placeholder: 'Search name, description, SKU', 'aria-label': 'Search products' });
  const st = h('select', { 'aria-label': 'Status' }, h('option', { value: '' }, 'Any status'),
    ['draft', 'active', 'archived'].map((s) => h('option', { value: s, selected: s === status }, s)));
  const form = h('form', { class: 'toolbar', onsubmit: (e) => {
    e.preventDefault();
    const n = new URLSearchParams();
    if (search.value.trim()) n.set('q', search.value.trim());
    if (st.value) n.set('status', st.value);
    location.hash = `#/products${n.size ? `?${n}` : ''}`;
  } }, search, st, h('button', { type: 'submit' }, 'Filter'), h('a', { href: '#/products/new' }, h('button', { type: 'button' }, 'New product')));
  await load(true);
  shell('#/products', [h('h1', {}, 'Products'), form,
    h('table', {}, h('thead', {}, h('tr', {}, ['Name', 'Status', 'Category', 'Variants', 'Price', 'Available'].map((t, i) => h('th', { class: i > 2 ? 'num' : '' }, t)))), body),
    h('p', {}, more)]);
}

async function categoriesFlat() {
  const { data } = await rawApi('GET', '/categories');
  return data;
}

const priceInput = (value = '') => h('input', { inputmode: 'decimal', value, placeholder: fromMinor(0), 'aria-label': 'Price' });

async function productEditor(id) {
  const cats = await categoriesFlat();
  const isNew = id === 'new';
  let product = isNew ? null : await api('GET', `/admin/products/${encodeURIComponent(id)}`);

  const name = h('input', { value: product?.name ?? '', required: true, maxlength: 200 });
  const slug = h('input', { value: product?.slug ?? '', placeholder: 'auto from name', maxlength: 100 });
  const statusSel = h('select', {}, ['draft', 'active', 'archived'].map((s) => h('option', { value: s, selected: (product?.status ?? 'draft') === s }, s)));
  const catSel = h('select', {}, h('option', { value: '' }, 'No category'), cats.map((c) => h('option', { value: c.id, selected: product?.category?.id === c.id }, c.name)));
  const desc = h('textarea', {}, product?.description ?? '');

  // first variant for a new product
  const v0 = { sku: h('input', { placeholder: 'SKU', 'aria-label': 'SKU' }), title: h('input', { value: 'Default', 'aria-label': 'Variant title' }), price: priceInput(), stock: h('input', { type: 'number', min: 0, value: 0, 'aria-label': 'Stock' }) };

  const save = h('button', { type: 'submit' }, isNew ? 'Create product' : 'Save product');
  const form = h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const body = { name: name.value, description: desc.value, status: statusSel.value, category_id: catSel.value || null };
      if (slug.value.trim()) body.slug = slug.value.trim();
      if (isNew) {
        const price = toMinor(v0.price.value);
        if (price === null) throw new Error('Enter a valid price, e.g. 19.99');
        body.variants = [{ sku: v0.sku.value.trim(), title: v0.title.value.trim() || 'Default', price_amount: price, stock_on_hand: Number(v0.stock.value) || 0 }];
        const created = await api('POST', '/admin/products', body);
        location.hash = `#/products/${created.id}`;
      } else {
        product = await api('PATCH', `/admin/products/${product.id}`, body);
        await render();
        flash('ok', 'Product saved.');
      }
    } catch (err) { if (err instanceof SignedOut) throw err; flash('err', err.message); } finally { save.disabled = false; }
  } },
  h('div', { class: 'form-grid' }, h('label', {}, 'Name', name), h('label', {}, 'Slug', slug), h('label', {}, 'Status', statusSel), h('label', {}, 'Category', catSel)),
  h('label', { style: 'margin-top:12px' }, 'Description', desc),
  isNew ? h('div', {}, h('h2', {}, 'First variant'), h('div', { class: 'form-grid' },
    h('label', {}, 'SKU', v0.sku), h('label', {}, 'Title', v0.title), h('label', {}, `Price (${currency.toUpperCase()})`, v0.price), h('label', {}, 'Stock', v0.stock))) : null,
  h('p', {}, save, ' ', h('a', { href: '#/products' }, 'Back to list')));

  async function render() {
    const parts = [h('h1', {}, isNew ? 'New product' : product.name), form];
    if (!isNew) parts.push(h('h2', {}, 'Variants'), variantsTable(), addVariantForm());
    shell('#/products', parts);
  }

  function variantsTable() {
    return h('div', {}, product.variants.map((v) => variantCard(v)));
  }

  function variantCard(v) {
    const title = h('input', { value: v.title, 'aria-label': 'Title' });
    const price = priceInput(fromMinor(v.price.amount));
    const active = h('input', { type: 'checkbox', checked: v.is_active, 'aria-label': 'Active' });
    const adjust = h('input', { type: 'number', value: 0, step: 1, style: 'width:6rem', 'aria-label': 'Stock adjustment' });
    const patch = async (body, okText) => {
      try {
        const updated = await api('PATCH', `/admin/variants/${v.id}`, { ...body, expected_version: v.version });
        product = updated;
        await render();
        flash('ok', okText);
      } catch (err) {
        if (err instanceof SignedOut) throw err;
        if (err instanceof ApiError && err.code === 'version_conflict') {
          product = await api('GET', `/admin/products/${product.id}`);
          await render();
          flash('err', 'Someone else changed this variant. The latest values are shown; redo your edit.');
        } else flash('err', err.message);
      }
    };
    return h('div', { class: 'card' },
      h('div', { class: 'row' }, h('strong', {}, v.sku), h('span', { class: 'muted' }, `on hand ${v.stock_on_hand} · reserved ${v.stock_reserved} · available ${v.available_quantity} · v${v.version}`)),
      h('div', { class: 'form-grid', style: 'margin:10px 0' }, h('label', {}, 'Title', title), h('label', {}, `Price (${currency.toUpperCase()})`, price), h('label', {}, 'Active', active)),
      h('div', { class: 'row' },
        h('button', { type: 'button', onclick: () => {
          const amount = toMinor(price.value);
          if (amount === null) return flash('err', 'Enter a valid price, e.g. 19.99');
          patch({ title: title.value, price_amount: amount, is_active: active.checked }, `${v.sku} saved.`);
        } }, 'Save variant'),
        h('span', { class: 'muted' }, '|'), h('label', { style: 'flex-direction:row;align-items:center;gap:6px' }, 'Adjust stock by', adjust),
        h('button', { class: 'secondary', type: 'button', onclick: () => {
          const n = Number(adjust.value);
          if (!Number.isInteger(n) || n === 0) return flash('err', 'Enter a non-zero whole number (negative removes stock).');
          patch({ stock_adjustment: n }, `Stock adjusted by ${n > 0 ? '+' : ''}${n}.`);
        } }, 'Apply')));
  }

  function addVariantForm() {
    const f = { sku: h('input', { required: true, 'aria-label': 'SKU' }), title: h('input', { required: true, 'aria-label': 'Title' }), price: priceInput(), stock: h('input', { type: 'number', min: 0, value: 0, 'aria-label': 'Stock' }) };
    return h('form', { class: 'card', onsubmit: async (e) => {
      e.preventDefault();
      const amount = toMinor(f.price.value);
      if (amount === null) return flash('err', 'Enter a valid price, e.g. 19.99');
      try {
        product = await api('POST', `/admin/products/${product.id}/variants`, { sku: f.sku.value.trim(), title: f.title.value.trim(), price_amount: amount, stock_on_hand: Number(f.stock.value) || 0 });
        await render();
        flash('ok', 'Variant added.');
      } catch (err) { if (err instanceof SignedOut) throw err; flash('err', err.message); }
    } }, h('h2', {}, 'Add variant'), h('div', { class: 'form-grid' },
      h('label', {}, 'SKU', f.sku), h('label', {}, 'Title', f.title), h('label', {}, `Price (${currency.toUpperCase()})`, f.price), h('label', {}, 'Stock', f.stock)),
    h('p', {}, h('button', { type: 'submit' }, 'Add variant')));
  }

  await render();
}

// ---------------------------------------------------------------- orders

const ORDER_STATUSES = ['pending_payment', 'paid', 'fulfilled', 'cancelled', 'expired', 'refunded'];

async function orderList(query) {
  const status = query.get('status') ?? '';
  const email = query.get('email') ?? '';
  const body = h('tbody');
  const more = h('button', { class: 'secondary', type: 'button' }, 'Load more');
  let cursor = null;
  const load = async (reset) => {
    const qs = new URLSearchParams({ limit: '25' });
    if (status) qs.set('status', status);
    if (email) qs.set('email', email);
    if (!reset && cursor) qs.set('cursor', cursor);
    const page = await api('GET', `/admin/orders?${qs}`);
    if (reset) body.replaceChildren();
    for (const o of page.data) {
      body.append(h('tr', { class: 'click', onclick: () => { location.hash = `#/orders/${o.id}`; } },
        h('td', {}, h('a', { href: `#/orders/${o.id}` }, o.number)), h('td', {}, when(o.created_at)), h('td', {}, o.email), h('td', {}, badge(o.status), ' ', o.attention ? h('span', { class: 'badge attention', title: o.attention }, 'attention') : null),
        h('td', { class: 'num' }, money(o.totals.total, o.currency))));
    }
    if (reset && page.data.length === 0) body.append(h('tr', {}, h('td', { colspan: 5, class: 'muted' }, 'No orders found.')));
    cursor = page.next_cursor;
    more.hidden = !cursor;
  };
  more.addEventListener('click', () => load(false).catch(showError));
  const st = h('select', { 'aria-label': 'Status' }, h('option', { value: '' }, 'Any status'), ORDER_STATUSES.map((s) => h('option', { value: s, selected: s === status }, s.replace('_', ' '))));
  const em = h('input', { type: 'email', value: email, placeholder: 'Exact customer email', 'aria-label': 'Email' });
  const form = h('form', { class: 'toolbar', onsubmit: (e) => {
    e.preventDefault();
    const n = new URLSearchParams();
    if (st.value) n.set('status', st.value);
    if (em.value.trim()) n.set('email', em.value.trim());
    location.hash = `#/orders${n.size ? `?${n}` : ''}`;
  } }, st, em, h('button', { type: 'submit' }, 'Filter'));
  await load(true);
  shell('#/orders', [h('h1', {}, 'Orders'), form,
    h('table', {}, h('thead', {}, h('tr', {}, ['Order', 'Placed', 'Email', 'Status', 'Total'].map((t, i) => h('th', { class: i === 4 ? 'num' : '' }, t)))), body), h('p', {}, more)]);
}

const ATTENTION = {
  paid_without_stock: 'Paid after the reservation expired and the stock is gone: fulfil manually or refund in Stripe.',
  amount_mismatch: 'Stripe reported a different amount or currency than the order. Check the payment before doing anything.',
  partial_refund: 'A partial refund was made in Stripe. The order status was left unchanged.',
  session_expire_failed: 'The Stripe session could not be expired after cancelling. It may still be payable until it expires.',
};

async function orderDetail(id) {
  const { order: o } = await api('GET', `/orders/${encodeURIComponent(id)}`);
  currency = o.currency;
  const act = (label, cls, confirmText, path) => h('button', { class: cls, type: 'button', onclick: async (e) => {
    if (!confirm(confirmText)) return;
    e.currentTarget.disabled = true;
    try {
      await api('POST', `/admin/orders/${o.id}/${path}`);
      await orderDetail(id);
      flash('ok', `Order ${o.number} updated.`);
    } catch (err) {
      if (err instanceof SignedOut) throw err;
      e.currentTarget.disabled = false;
      flash('err', err.message);
    }
  } }, label);
  const actions = [];
  if (o.status === 'paid') actions.push(act('Mark fulfilled', '', `Mark ${o.number} as fulfilled?`, 'fulfil'));
  if (o.status === 'paid') actions.push(act('Cancel and refund', 'danger', `Refund ${money(o.totals.total, o.currency)} to the customer and return the stock? This cannot be undone.`, 'cancel'));
  if (o.status === 'pending_payment') actions.push(act('Cancel order', 'danger', `Cancel ${o.number} and release its stock?`, 'cancel'));

  shell('#/orders', [
    h('p', {}, h('a', { href: '#/orders' }, '← Orders')),
    h('h1', {}, `Order ${o.number} `, badge(o.status)),
    o.attention ? h('div', { class: 'notice', role: 'alert' }, `Needs attention: ${ATTENTION[o.attention] ?? o.attention}`) : null,
    h('div', { class: 'card' },
      h('div', { class: 'form-grid' },
        h('div', {}, h('div', { class: 'muted' }, 'Customer'), o.email, o.customer_id ? ' (account)' : ' (guest)'),
        h('div', {}, h('div', { class: 'muted' }, 'Placed'), when(o.created_at)),
        h('div', {}, h('div', { class: 'muted' }, 'Paid'), when(o.paid_at)),
        h('div', {}, h('div', { class: 'muted' }, 'Fulfilled'), when(o.fulfilled_at)),
        h('div', {}, h('div', { class: 'muted' }, 'Stock'), o.stock_state),
        h('div', {}, h('div', { class: 'muted' }, 'Stripe session'), o.stripe_checkout_session_id ?? '—'),
        h('div', {}, h('div', { class: 'muted' }, 'Payment intent'), o.stripe_payment_intent_id ?? '—')),
      h('p', { class: 'row' }, actions)),
    h('table', {}, h('thead', {}, h('tr', {}, ['Item', 'SKU', 'Unit', 'Qty', 'Total'].map((t, i) => h('th', { class: i > 1 ? 'num' : '' }, t)))),
      h('tbody', {}, o.lines.map((l) => h('tr', {}, h('td', {}, l.product_name, l.title !== 'Default' ? ` (${l.title})` : ''), h('td', {}, l.sku),
        h('td', { class: 'num' }, money(l.unit_amount, o.currency)), h('td', { class: 'num' }, String(l.quantity)), h('td', { class: 'num' }, money(l.line_total, o.currency)))),
      h('tr', {}, h('td', { colspan: 4, class: 'num' }, 'Subtotal'), h('td', { class: 'num' }, money(o.totals.subtotal, o.currency))),
      h('tr', {}, h('td', { colspan: 4, class: 'num' }, 'Tax'), h('td', { class: 'num' }, money(o.totals.tax, o.currency))),
      h('tr', {}, h('td', { colspan: 4, class: 'num' }, h('strong', {}, 'Total')), h('td', { class: 'num' }, h('strong', {}, money(o.totals.total, o.currency)))))),
    h('h2', {}, 'History'),
    h('ul', { class: 'timeline card' }, o.events.map((e) => h('li', {}, h('strong', {}, `${e.from ? `${e.from} → ` : ''}${e.to}`), ` · ${e.reason} · ${e.actor}`, h('div', { class: 'muted' }, when(e.at))))),
  ]);
}

// ---------------------------------------------------------------- categories

async function categoriesView() {
  const cats = await categoriesFlat();
  const byId = new Map(cats.map((c) => [c.id, c]));
  const depth = (c) => { let d = 0; for (let p = c.parent_id && byId.get(c.parent_id); p && d < 10; p = p.parent_id && byId.get(p.parent_id)) d++; return d; };
  const ordered = [];
  const walk = (parent) => cats.filter((c) => (c.parent_id ?? null) === parent).forEach((c) => { ordered.push(c); walk(c.id); });
  walk(null);
  const name = h('input', { required: true, placeholder: 'Category name', 'aria-label': 'Name' });
  const parent = h('select', { 'aria-label': 'Parent' }, h('option', { value: '' }, 'Top level'), cats.map((c) => h('option', { value: c.id }, c.name)));
  const run = async (fn, okText) => {
    try { await fn(); await categoriesView(); flash('ok', okText); } catch (err) { if (err instanceof SignedOut) throw err; flash('err', err.message); }
  };
  shell('#/categories', [
    h('h1', {}, 'Categories'),
    h('form', { class: 'toolbar card', onsubmit: (e) => { e.preventDefault(); run(() => api('POST', '/admin/categories', { name: name.value, parent_id: parent.value || null }), 'Category created.'); } },
      name, parent, h('button', { type: 'submit' }, 'Add category')),
    h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Slug'), h('th'))),
      h('tbody', {}, ordered.map((c) => h('tr', {}, h('td', { style: `padding-left:${8 + depth(c) * 20}px` }, c.name), h('td', { class: 'muted' }, c.slug),
        h('td', { class: 'row' },
          h('button', { class: 'secondary', type: 'button', onclick: () => { const n = prompt('New name', c.name); if (n && n.trim() && n !== c.name) run(() => api('PATCH', `/admin/categories/${c.id}`, { name: n.trim() }), 'Category renamed.'); } }, 'Rename'),
          h('button', { class: 'secondary', type: 'button', onclick: () => { if (confirm(`Delete "${c.name}"? Its products become uncategorised and its children move up.`)) run(() => api('DELETE', `/admin/categories/${c.id}`), 'Category deleted.'); } }, 'Delete')))))),
  ]);
}

// ---------------------------------------------------------------- router

function showError(err) {
  if (err instanceof SignedOut) return loginView();
  const nodes = [h('div', { class: 'notice', role: 'alert' }, err instanceof Error ? err.message : String(err))];
  if (err instanceof ApiError && err.status === 403) { session.token = null; return loginView(); }
  if (document.getElementById('flash')) document.getElementById('flash').replaceChildren(...nodes);
  else shell('', nodes);
}

async function route() {
  if (!session.token) return loginView();
  const [path, qs = ''] = location.hash.replace(/^#/, '').split('?');
  const query = new URLSearchParams(qs);
  const seg = path.split('/').filter(Boolean);
  try {
    if (seg.length === 0) await dashboard();
    else if (seg[0] === 'products') await (seg[1] ? productEditor(decodeURIComponent(seg[1])) : productList(query));
    else if (seg[0] === 'orders') await (seg[1] ? orderDetail(decodeURIComponent(seg[1])) : orderList(query));
    else if (seg[0] === 'categories') await categoriesView();
    else await dashboard();
  } catch (err) {
    showError(err);
  }
}

window.addEventListener('hashchange', route);
route();
