import { ApiError, api, h, money, safeNavigate } from './common.js';

const app = document.getElementById('app');
const cartLink = document.getElementById('cart-link');
const store = {
  get cart() { try { return JSON.parse(localStorage.getItem('hc_cart') ?? 'null'); } catch { return null; } },
  set cart(v) { v ? localStorage.setItem('hc_cart', JSON.stringify(v)) : localStorage.removeItem('hc_cart'); },
};

// ---------------------------------------------------------------- cart plumbing

async function ensureCart() {
  const saved = store.cart;
  if (saved) {
    try {
      const { cart } = await api('GET', `/carts/${saved.id}`, { headers: { 'x-cart-token': saved.token } });
      return { ...saved, view: cart };
    } catch (err) {
      if (!(err instanceof ApiError) || ![404, 409, 410].includes(err.status)) throw err;
      store.cart = null; // expired, converted or unknown: start a fresh one
    }
  }
  const res = await api('POST', '/carts');
  store.cart = { id: res.cart.id, token: res.cart_token };
  return { ...store.cart, view: res.cart };
}

const cartHeaders = (c) => ({ 'x-cart-token': c.token });

async function refreshBadge() {
  try {
    const saved = store.cart;
    if (!saved) return void (cartLink.textContent = 'Cart');
    const { cart } = await api('GET', `/carts/${saved.id}`, { headers: cartHeaders(saved) });
    cartLink.textContent = cart.item_count ? `Cart (${cart.item_count})` : 'Cart';
  } catch {
    cartLink.textContent = 'Cart';
  }
}

// ---------------------------------------------------------------- views

function errorBox(err) {
  return h('div', { class: 'notice', role: 'alert' }, err instanceof Error ? err.message : String(err));
}

async function catalogView(params) {
  const q = params.get('q') ?? '';
  const category = params.get('category') ?? '';
  const sort = params.get('sort') ?? 'newest';
  const { data: categories } = await api('GET', '/categories');

  const grid = h('div', { class: 'grid' });
  const more = h('button', { class: 'secondary', type: 'button' }, 'Load more');
  const empty = h('p', { class: 'muted', hidden: true }, 'No products match.');
  let cursor = null;

  async function load(reset) {
    const qs = new URLSearchParams({ limit: '12', sort });
    if (q) qs.set('q', q);
    if (category) qs.set('category', category);
    if (!reset && cursor) qs.set('cursor', cursor);
    const page = await api('GET', `/products?${qs}`);
    if (reset) grid.replaceChildren();
    for (const p of page.data) grid.append(productCard(p));
    cursor = page.next_cursor;
    more.hidden = !cursor;
    empty.hidden = grid.children.length > 0;
  }
  more.addEventListener('click', () => load(false).catch((e) => app.prepend(errorBox(e))));

  const search = h('input', { type: 'search', name: 'q', placeholder: 'Search products', value: q, 'aria-label': 'Search' });
  const cat = h('select', { 'aria-label': 'Category' }, h('option', { value: '' }, 'All categories'),
    categories.map((c) => h('option', { value: c.slug, selected: c.slug === category }, c.name)));
  const srt = h('select', { 'aria-label': 'Sort' }, h('option', { value: 'newest', selected: sort === 'newest' }, 'Newest'),
    h('option', { value: 'name', selected: sort === 'name' }, 'Name'));
  const form = h('form', { class: 'filters', onsubmit: (e) => {
    e.preventDefault();
    const next = new URLSearchParams();
    if (search.value.trim()) next.set('q', search.value.trim());
    if (cat.value) next.set('category', cat.value);
    if (srt.value !== 'newest') next.set('sort', srt.value);
    location.hash = `#/${next.size ? `?${next}` : ''}`;
  } }, search, cat, srt, h('button', { type: 'submit' }, 'Apply'));

  await load(true);
  return [h('h1', {}, 'Products'), form, grid, empty, h('p', {}, more)];
}

function productCard(p) {
  const range = p.price_range;
  const price = !range ? 'Unavailable' : range.min === range.max ? money(range.min, range.currency) : `from ${money(range.min, range.currency)}`;
  return h('a', { class: 'card', href: `#/p/${encodeURIComponent(p.slug)}` },
    h('div', { class: 'thumb', 'aria-hidden': 'true' }, p.name.slice(0, 1).toUpperCase()),
    h('strong', {}, p.name),
    h('span', { class: 'muted' }, p.category?.name ?? 'Uncategorised'),
    h('span', {}, price),
    h('span', { class: p.in_stock ? 'badge' : 'badge out' }, p.in_stock ? 'In stock' : 'Sold out'));
}

async function productView(slug) {
  const p = await api('GET', `/products/${encodeURIComponent(slug)}`);
  const variants = p.variants;
  const sel = h('select', { id: 'variant', 'aria-label': 'Variant' }, variants.map((v) =>
    h('option', { value: v.id, disabled: !v.in_stock }, `${v.title} · ${money(v.price.amount, v.price.currency)}${v.in_stock ? '' : ' (sold out)'}`)));
  const qty = h('input', { type: 'number', min: 1, max: 99, value: 1, style: 'width:5rem', 'aria-label': 'Quantity' });
  const status = h('p', { role: 'status' });
  const stockNote = h('span', { class: 'muted' });
  const add = h('button', { type: 'button', onclick: async () => {
    add.disabled = true;
    status.className = '';
    try {
      const cart = await ensureCart();
      await api('POST', `/carts/${cart.id}/items`, { body: { variant_id: sel.value, quantity: Math.max(1, Number(qty.value) || 1) }, headers: cartHeaders(cart) });
      status.className = 'ok';
      status.textContent = 'Added to your cart.';
      await refreshBadge();
    } catch (e) {
      status.className = 'error';
      status.textContent = e instanceof ApiError && e.code === 'insufficient_stock' ? `Only ${e.details?.available ?? 0} available.` : e.message;
    } finally {
      add.disabled = false;
    }
  } }, 'Add to cart');
  const sync = () => {
    const v = variants.find((x) => x.id === sel.value);
    stockNote.textContent = v ? (v.in_stock ? `${v.available_quantity} available` : 'Sold out') : '';
    add.disabled = !v?.in_stock;
  };
  sel.addEventListener('change', sync);
  const first = variants.find((v) => v.in_stock);
  if (first) sel.value = first.id;
  sync();
  return [
    h('p', {}, h('a', { href: '#/' }, '← All products')),
    h('div', { class: 'panel' },
      h('h1', {}, p.name),
      h('p', { class: 'muted' }, p.category?.name ?? ''),
      h('p', {}, p.description || 'No description.'),
      variants.length ? h('div', { class: 'row' }, sel, qty, add, stockNote) : h('p', { class: 'muted' }, 'Not available right now.'),
      status),
  ];
}

const LINE_ISSUES = { unavailable: 'No longer available', insufficient_stock: 'Not enough stock', currency_mismatch: 'Price changed currency' };

async function cartView() {
  const cart = await ensureCart();
  const v = cart.view;
  if (v.lines.length === 0) return [h('h1', {}, 'Your cart'), h('p', { class: 'muted' }, 'Your cart is empty.'), h('a', { href: '#/' }, 'Browse products')];

  const reload = () => route();
  const setQty = (line, quantity) => api('PUT', `/carts/${cart.id}/items/${line.variant_id}`, { body: { quantity }, headers: cartHeaders(cart) }).then(reload, (e) => app.prepend(errorBox(e)));

  const rows = v.lines.map((l) => h('tr', {},
    h('td', {}, h('a', { href: `#/p/${encodeURIComponent(l.product_slug)}` }, l.product_name), l.title !== 'Default' ? ` (${l.title})` : '',
      l.issue ? h('div', { class: 'error' }, `${LINE_ISSUES[l.issue] ?? l.issue}${l.issue === 'insufficient_stock' ? ` (${l.available_quantity} left)` : ''}`) : null),
    h('td', { class: 'num' }, money(l.unit_amount, v.currency)),
    h('td', { class: 'num' },
      h('button', { class: 'secondary', type: 'button', 'aria-label': 'Decrease', onclick: () => setQty(l, l.quantity - 1) }, '−'), ` ${l.quantity} `,
      h('button', { class: 'secondary', type: 'button', 'aria-label': 'Increase', onclick: () => setQty(l, l.quantity + 1) }, '+')),
    h('td', { class: 'num' }, money(l.line_total, v.currency)),
    h('td', {}, h('button', { class: 'secondary', type: 'button', onclick: () => setQty(l, 0) }, 'Remove'))));

  const email = h('input', { type: 'email', required: true, placeholder: 'you@example.com', autocomplete: 'email', 'aria-label': 'Email for your receipt' });
  const status = h('p', { role: 'status', class: 'error' });
  let attempt = null; // one Idempotency-Key per checkout attempt: a double click or retry never makes two orders
  const pay = h('button', { type: 'submit', disabled: !v.checkout_ready }, 'Pay with Stripe (test mode)');
  const form = h('form', { class: 'row', onsubmit: async (e) => {
    e.preventDefault();
    pay.disabled = true;
    status.textContent = '';
    const body = { email: email.value.trim(), success_url: `${location.origin}/shop/success.html`, cancel_url: `${location.origin}/shop/#/cart` };
    const fingerprint = JSON.stringify([body, v.updated_at]);
    if (!attempt || attempt.fingerprint !== fingerprint) attempt = { fingerprint, key: crypto.randomUUID() };
    try {
      const res = await api('POST', `/carts/${cart.id}/checkout`, { body, headers: { ...cartHeaders(cart), 'idempotency-key': attempt.key } });
      localStorage.setItem('hc_last_order', JSON.stringify({ id: res.order.id, token: res.order_token }));
      store.cart = null; // the cart is now an order
      safeNavigate(res.checkout_url);
    } catch (err) {
      status.textContent = err.message;
      if (err instanceof ApiError && err.status === 409) route(); // cart changed under us
      pay.disabled = !v.checkout_ready;
    }
  } }, email, pay);

  return [
    h('h1', {}, 'Your cart'),
    h('div', { class: 'panel' },
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Item'), h('th', { class: 'num' }, 'Price'), h('th', { class: 'num' }, 'Qty'), h('th', { class: 'num' }, 'Total'), h('th'))), h('tbody', {}, rows)),
      h('div', { class: 'totals' },
        h('div', {}, h('span', {}, 'Subtotal'), h('span', {}, money(v.totals.subtotal, v.currency))),
        v.totals.tax_rate_bps ? h('div', {}, h('span', {}, `Tax (${v.totals.tax_rate_bps / 100}%)`), h('span', {}, money(v.totals.tax, v.currency))) : null,
        h('div', { class: 'grand' }, h('span', {}, 'Total'), h('span', {}, money(v.totals.total, v.currency)))),
      v.checkout_ready ? null : h('p', { class: 'error' }, 'Fix the highlighted items to continue.'),
      form, status),
  ];
}

// ---------------------------------------------------------------- router

async function route() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  const params = new URLSearchParams(query);
  app.replaceChildren(h('p', { class: 'muted' }, 'Loading…'));
  try {
    let nodes;
    if (path.startsWith('/p/')) nodes = await productView(decodeURIComponent(path.slice(3)));
    else if (path === '/cart') nodes = await cartView();
    else nodes = await catalogView(params);
    app.replaceChildren(...nodes);
  } catch (err) {
    app.replaceChildren(errorBox(err), h('a', { href: '#/' }, 'Back to products'));
  }
  refreshBadge();
}

window.addEventListener('hashchange', route);
route();
