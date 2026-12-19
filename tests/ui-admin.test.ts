// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionCompleted } from './fakes.js';
import { orderRow, pendingOrder, stock } from './flows.js';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { ariaField, bindFetch, button, field, loadScript, resetPage, text, waitFor } from './ui-helpers.js';

let ctx: TestCtx;

beforeEach(async () => {
  ctx = await makeApp({ LOW_STOCK_THRESHOLD: '3' });
  await ctx.adminToken(); // creates admin@example.com / admin-password-123
  bindFetch(ctx.app);
  resetPage();
  window.confirm = () => true;
});
afterEach(async () => {
  await ctx.close();
});

async function openAdmin(hash = '#/') {
  window.history.replaceState({}, '', `/admin/${hash}`);
  await loadScript('admin/admin');
}

async function signIn(hash = '#/') {
  await openAdmin(hash);
  await waitFor(() => expect(text()).toContain('Admin sign in'));
  ariaField('Email').value = 'admin@example.com';
  ariaField('Password').value = 'admin-password-123';
  button('Sign in').click();
}

describe('admin: access', () => {
  it('shows the login form, rejects a wrong password and a non-admin account', async () => {
    await openAdmin();
    await waitFor(() => expect(text()).toContain('Admin sign in'));
    ariaField('Email').value = 'admin@example.com';
    ariaField('Password').value = 'wrong-password-123';
    button('Sign in').click();
    await waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toMatch(/invalid/i));
    expect(sessionStorage.getItem('hc_admin_token')).toBeNull();

    await ctx.customer('shopper@example.com');
    ariaField('Email').value = 'shopper@example.com';
    ariaField('Password').value = 'customer-password-1';
    button('Sign in').click();
    await waitFor(() => expect(text()).toContain('not an administrator'));
    expect(sessionStorage.getItem('hc_admin_token')).toBeNull();
  });

  it('signs in, shows the dashboard, and signs out again', async () => {
    await signIn();
    await waitFor(() => expect(text()).toContain('Dashboard'));
    expect(text()).toContain('Revenue, last 7 days');
    expect(text()).toContain('admin@example.com');
    expect(sessionStorage.getItem('hc_admin_token')).not.toBeNull();
    [...document.querySelectorAll<HTMLAnchorElement>('aside a')].find((a) => a.textContent === 'Sign out')!.click();
    await waitFor(() => expect(text()).toContain('Admin sign in'));
    expect(sessionStorage.getItem('hc_admin_token')).toBeNull();
  });

  it('falls back to the login form when the token stops working', async () => {
    await signIn();
    await waitFor(() => expect(text()).toContain('Dashboard'));
    sessionStorage.setItem('hc_admin_token', 'garbage');
    window.location.hash = '#/orders';
    await waitFor(() => expect(text()).toContain('Admin sign in'));
  });
});

describe('admin: dashboard and low stock', () => {
  it('shows revenue, counts and low-stock variants that link to their product', async () => {
    const p = await seedProduct(ctx, { name: 'Scarce Scarf' }, [{ sku: 'SCARF', price_amount: 3000, stock_on_hand: 2 }]);
    const order = await pendingOrder(ctx, [[p.variants[0].id, 1]]);
    await ctx.webhook(sessionCompleted({ id: order.sessionId, orderId: order.order.id, total: order.order.totals.total }));
    await signIn();
    await waitFor(() => expect(text()).toContain('Scarce Scarf'));
    expect(text()).toContain('$30.00 (1 orders)');
    expect(text()).toContain('Low stock (≤ 3)');
    (document.querySelector('tr.click') as HTMLElement).click();
    await waitFor(() => expect(window.location.hash).toBe(`#/products/${p.id}`));
    await waitFor(() => expect(text()).toContain('SCARF'));
  });
});

describe('admin: products', () => {
  it('creates a product with its first variant, then edits it, adds a variant and adjusts stock', async () => {
    await signIn('#/products/new');
    await waitFor(() => expect(text()).toContain('New product'));
    field('Name').value = 'Canvas Bag';
    field('Status').value = 'active';
    field('SKU').value = 'BAG-1';
    field('Price (USD)').value = '19.99';
    field('Stock').value = '5';
    button('Create product').click();
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/products\/prod_/));
    await waitFor(() => expect(text()).toContain('BAG-1'));
    const row = ctx.db.prepare("SELECT id, status FROM products WHERE name = 'Canvas Bag'").get() as { id: string; status: string };
    expect(row.status).toBe('active');
    const variant = ctx.db.prepare('SELECT id, price_amount, stock_on_hand FROM variants WHERE sku = ?').get('BAG-1') as any;
    expect(variant).toMatchObject({ price_amount: 1999, stock_on_hand: 5 });

    // rename the product
    field('Name').value = 'Canvas Tote';
    button('Save product').click();
    await waitFor(() => expect(text()).toContain('Product saved.'));
    expect(ctx.db.prepare('SELECT name FROM products WHERE id = ?').get(row.id)).toEqual({ name: 'Canvas Tote' });

    // adjust stock by +3 then -1
    ariaField('Stock adjustment').value = '3';
    button('Apply').click();
    await waitFor(() => expect(text()).toContain('Stock adjusted by +3.'));
    expect(stock(ctx, variant.id).on_hand).toBe(8);
    ariaField('Stock adjustment').value = '-1';
    button('Apply').click();
    await waitFor(() => expect(text()).toContain('Stock adjusted by -1.'));
    expect(stock(ctx, variant.id).on_hand).toBe(7);

    // add a second variant
    const add = [...document.querySelectorAll('form')].find((f) => f.textContent?.includes('Add variant'))!;
    (add.querySelector('[aria-label=SKU]') as HTMLInputElement).value = 'BAG-2';
    (add.querySelector('[aria-label=Title]') as HTMLInputElement).value = 'Large';
    (add.querySelector('[aria-label=Price]') as HTMLInputElement).value = '24.50';
    button('Add variant', add).click();
    await waitFor(() => expect(text()).toContain('Variant added.'));
    expect(ctx.db.prepare('SELECT price_amount FROM variants WHERE sku = ?').get('BAG-2')).toEqual({ price_amount: 2450 });
  });

  it('refuses an invalid price in the browser and surfaces API errors (duplicate SKU)', async () => {
    await seedProduct(ctx, { name: 'Taken' }, [{ sku: 'DUP', price_amount: 100, stock_on_hand: 1 }]);
    await signIn('#/products/new');
    await waitFor(() => expect(text()).toContain('New product'));
    field('Name').value = 'Another';
    field('SKU').value = 'DUP';
    field('Price (USD)').value = 'abc';
    button('Create product').click();
    await waitFor(() => expect(text()).toContain('Enter a valid price'));
    field('Price (USD)').value = '5';
    button('Create product').click();
    await waitFor(() => expect(text()).toMatch(/SKU "DUP" is already in use/));
  });

  it('shows the current values when another admin changed the variant first (version conflict)', async () => {
    const p = await seedProduct(ctx, { name: 'Racing Bike' }, [{ sku: 'BIKE', price_amount: 50000, stock_on_hand: 3 }]);
    await signIn(`#/products/${p.id}`);
    await waitFor(() => expect(text()).toContain('BIKE'));
    // someone else edits the price in the meantime
    const other = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${p.variants[0].id}`, token: await ctx.adminToken(), payload: { price_amount: 45000 } });
    expect(other.status).toBe(200);
    ariaField('Price').value = '480';
    button('Save variant').click();
    await waitFor(() => expect(text()).toContain('Someone else changed this variant'));
    expect(ctx.db.prepare('SELECT price_amount FROM variants WHERE id = ?').get(p.variants[0].id)).toEqual({ price_amount: 45000 });
    expect(ariaField('Price').value).toBe('450.00'); // reloaded
  });

  it('lists with search and status filter and loads more', async () => {
    for (let i = 1; i <= 27; i++) await seedProduct(ctx, { name: `Widget ${String(i).padStart(2, '0')}` }, [{ sku: `W-${i}`, price_amount: 100, stock_on_hand: 1 }]);
    await seedProduct(ctx, { name: 'Gadget', status: 'draft' }, [{ sku: 'G-1', price_amount: 100, stock_on_hand: 1 }]);
    await signIn('#/products');
    // Products created within the same millisecond tie on created_at, so page order
    // between them is not fixed; check the page size, then that all 28 arrive.
    await waitFor(() => expect(document.querySelectorAll('tbody tr.click').length).toBe(25));
    button('Load more').click();
    await waitFor(() => expect(document.querySelectorAll('tbody tr.click').length).toBe(28));
    expect(text()).toContain('Gadget');

    (document.querySelector('select[aria-label=Status]') as HTMLSelectElement).value = 'draft';
    button('Filter').click();
    await waitFor(() => expect(document.querySelectorAll('tbody tr.click').length).toBe(1));
    expect(text()).toContain('Gadget');
  });

  it('renders product names as text, not HTML', async () => {
    await seedProduct(ctx, { name: '<img src=x onerror=alert(1)>' }, [{ sku: 'X', price_amount: 100, stock_on_hand: 1 }]);
    await signIn('#/products');
    await waitFor(() => expect(text()).toContain('<img src=x onerror=alert(1)>'));
    expect(document.querySelector('main img')).toBeNull();
  });
});

describe('admin: orders', () => {
  async function paid(qty = 1) {
    const mug = ctx.db.prepare("SELECT id FROM variants WHERE sku = 'MUG'").get() as { id: string } | undefined;
    const variantId = mug?.id ?? (await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 1000, stock_on_hand: 20 }])).variants[0].id;
    const p = await pendingOrder(ctx, [[variantId, qty]]);
    await ctx.webhook(sessionCompleted({ id: p.sessionId, orderId: p.order.id, total: p.order.totals.total }));
    return p;
  }

  it('lists orders, filters by status and opens the detail with its history', async () => {
    const a = await paid(2);
    await signIn('#/orders');
    await waitFor(() => expect(text()).toContain(a.order.number));
    expect(text()).toContain('$20.00');
    (document.querySelector('select[aria-label=Status]') as HTMLSelectElement).value = 'pending_payment';
    button('Filter').click();
    await waitFor(() => expect(text()).toContain('No orders found.'));
    window.location.hash = `#/orders/${a.order.id}`;
    await waitFor(() => expect(text()).toContain('History'));
    expect(text()).toContain('pending_payment → paid');
    expect(text()).toContain('MUG');
  });

  it('fulfils a paid order after confirmation, and does nothing if the admin declines', async () => {
    const a = await paid();
    await signIn(`#/orders/${a.order.id}`);
    await waitFor(() => expect(text()).toContain('Mark fulfilled'));
    window.confirm = () => false;
    button('Mark fulfilled').click();
    await new Promise((r) => setTimeout(r, 50));
    expect(orderRow(ctx, a.order.id).status).toBe('paid');
    window.confirm = () => true;
    button('Mark fulfilled').click();
    await waitFor(() => expect(text()).toContain(`Order ${a.order.number} updated.`));
    expect(orderRow(ctx, a.order.id).status).toBe('fulfilled');
    expect(text()).not.toContain('Mark fulfilled');
  });

  it('cancels and refunds a paid order, returning the stock', async () => {
    const a = await paid(3);
    const variant = ctx.db.prepare("SELECT id FROM variants WHERE sku = 'MUG'").get() as { id: string };
    expect(stock(ctx, variant.id).on_hand).toBe(17);
    await signIn(`#/orders/${a.order.id}`);
    await waitFor(() => expect(text()).toContain('Cancel and refund'));
    button('Cancel and refund').click();
    await waitFor(() => expect(orderRow(ctx, a.order.id).status).toBe('refunded'));
    expect(stock(ctx, variant.id).on_hand).toBe(20);
    expect(ctx.gateway.refunds).toHaveLength(1);
  });

  it('cancels a pending order and releases its reservation', async () => {
    const variant = (await seedProduct(ctx, { name: 'Pen' }, [{ sku: 'PEN', price_amount: 300, stock_on_hand: 5 }])).variants[0].id;
    const p = await pendingOrder(ctx, [[variant, 2]]);
    await signIn(`#/orders/${p.order.id}`);
    await waitFor(() => expect(text()).toContain('Cancel order'));
    button('Cancel order').click();
    await waitFor(() => expect(orderRow(ctx, p.order.id).status).toBe('cancelled'));
    expect(stock(ctx, variant)).toEqual({ on_hand: 5, reserved: 0 });
  });

  it('highlights orders that need attention with an explanation', async () => {
    const variant = (await seedProduct(ctx, { name: 'Pen' }, [{ sku: 'PEN', price_amount: 300, stock_on_hand: 5 }])).variants[0].id;
    const p = await pendingOrder(ctx, [[variant, 1]]);
    await ctx.webhook(sessionCompleted({ id: p.sessionId, orderId: p.order.id, total: 1 }));
    await signIn(`#/orders/${p.order.id}`);
    await waitFor(() => expect(document.querySelector('.notice')?.textContent).toContain('Needs attention'));
  });
});

describe('admin: categories', () => {
  it('creates a nested category, renames and deletes it', async () => {
    await signIn('#/categories');
    await waitFor(() => expect(text()).toContain('Add category'));
    ariaField('Name').value = 'Clothing';
    button('Add category').click();
    await waitFor(() => expect(text()).toContain('Category created.'));
    (document.querySelector('select[aria-label=Parent]') as HTMLSelectElement).value = (ctx.db.prepare("SELECT id FROM categories WHERE name = 'Clothing'").get() as any).id;
    ariaField('Name').value = 'Shirts';
    button('Add category').click();
    await waitFor(() => expect(text()).toContain('Shirts'));
    expect(ctx.db.prepare("SELECT parent_id IS NOT NULL AS child FROM categories WHERE name = 'Shirts'").get()).toEqual({ child: 1 });

    window.prompt = () => 'Tees';
    button('Rename', document.querySelectorAll('tbody tr')[1] as HTMLElement).click();
    await waitFor(() => expect(text()).toContain('Category renamed.'));
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM categories WHERE name = 'Tees'").get()).toEqual({ n: 1 });

    button('Delete', document.querySelectorAll('tbody tr')[1] as HTMLElement).click();
    await waitFor(() => expect(text()).toContain('Category deleted.'));
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM categories').get()).toEqual({ n: 1 });
  });
});

describe('front-end files', () => {
  it('keeps the two copies of common.js identical', () => {
    expect(readFileSync('public/admin/common.js', 'utf8')).toBe(readFileSync('public/shop/common.js', 'utf8'));
  });
});
