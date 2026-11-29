// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DevGateway } from '../src/modules/payments/dev-gateway.js';
import { orderRow, stock } from './flows.js';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { ariaField, bindFetch, button, loadScript, resetPage, text, waitFor } from './ui-helpers.js';

let ctx: TestCtx;
let tee: any;

beforeEach(async () => {
  ctx = await makeApp({ TAX_RATE_BPS: '1000' }, { gateway: new DevGateway('http://localhost:3000') });
  const cat = await ctx.req({ method: 'POST', url: '/v1/admin/categories', token: await ctx.adminToken(), payload: { name: 'Apparel' } });
  tee = await seedProduct(ctx, { name: 'Logo Tee', category_id: cat.body.id, description: 'Soft cotton' }, [
    { sku: 'TEE-S', title: 'S', price_amount: 2500, stock_on_hand: 4 },
    { sku: 'TEE-M', title: 'M', price_amount: 2500, stock_on_hand: 0 },
  ]);
  await seedProduct(ctx, { name: 'Coffee Mug' }, [{ sku: 'MUG', price_amount: 1200, stock_on_hand: 9 }]);
  bindFetch(ctx.app);
  resetPage();
  window.confirm = () => true;
});
afterEach(async () => {
  await ctx.close();
});

async function openShop(hash = '') {
  window.history.replaceState({}, '', `/shop/${hash}`);
  await loadScript('shop/shop');
}

describe('storefront', () => {
  it('lists products, filters by search and shows sold-out state', async () => {
    await openShop();
    await waitFor(() => expect(text()).toContain('Logo Tee'));
    expect(text()).toContain('Coffee Mug');
    expect(text()).toContain('$12.00');

    (document.querySelector('input[name=q]') as HTMLInputElement).value = 'mug';
    button('Apply').click();
    await waitFor(() => expect(text()).not.toContain('Logo Tee'));
    expect(text()).toContain('Coffee Mug');
  });

  it('renders catalogue data as text, never as markup', async () => {
    await seedProduct(ctx, { name: '<img src=x onerror=alert(1)>Evil', description: '<script>window.pwned=1</script>' }, [{ sku: 'EVIL', price_amount: 100, stock_on_hand: 1 }]);
    await openShop();
    await waitFor(() => expect(text()).toContain('<img src=x onerror=alert(1)>Evil'));
    expect(document.querySelector('main img')).toBeNull();
    expect((window as any).pwned).toBeUndefined();
  });

  it('adds a variant to a guest cart, shows the badge and the priced cart with tax', async () => {
    await openShop(`#/p/${tee.slug}`);
    await waitFor(() => expect(text()).toContain('Logo Tee'));
    const select = document.querySelector('select#variant') as HTMLSelectElement;
    expect(select.value).toBe(tee.variants[0].id); // first in-stock variant preselected
    expect([...select.options].find((o) => o.textContent?.includes('(sold out)'))?.disabled).toBe(true);
    ariaField('Quantity').value = '2';
    button('Add to cart').click();
    await waitFor(() => expect(text()).toContain('Added to your cart.'));
    await waitFor(() => expect(document.getElementById('cart-link')!.textContent).toBe('Cart (2)'));

    window.location.hash = '#/cart';
    await waitFor(() => expect(text()).toContain('Your cart'));
    await waitFor(() => expect(text()).toContain('$55.00')); // 2 x 25.00 + 10% tax
    expect(text()).toContain('Subtotal');
    expect(text()).toContain('Tax (10%)');
  });

  it('reports not enough stock instead of failing silently', async () => {
    await openShop(`#/p/${tee.slug}`);
    await waitFor(() => expect(text()).toContain('Logo Tee'));
    ariaField('Quantity').value = '9';
    button('Add to cart').click();
    await waitFor(() => expect(text()).toContain('Only 4 available.'));
  });

  it('checks out, "pays" on the dev page and shows the paid order', async () => {
    await openShop(`#/p/${tee.slug}`);
    await waitFor(() => expect(text()).toContain('Logo Tee'));
    ariaField('Quantity').value = '2';
    button('Add to cart').click();
    await waitFor(() => expect(text()).toContain('Added to your cart.'));
    window.location.hash = '#/cart';
    await waitFor(() => expect(text()).toContain('Pay with Stripe (test mode)'));

    ariaField('Email for your receipt').value = 'shopper@example.com';
    button('Pay with Stripe (test mode)').click();
    await waitFor(() => expect(localStorage.getItem('hc_last_order')).not.toBeNull());
    const last = JSON.parse(localStorage.getItem('hc_last_order')!);
    expect(localStorage.getItem('hc_cart')).toBeNull();
    expect(orderRow(ctx, last.id)).toMatchObject({ status: 'pending_payment', email: 'shopper@example.com', total: 5500 });
    expect(stock(ctx, tee.variants[0].id)).toEqual({ on_hand: 4, reserved: 2 });

    // The simulator page the shopper lands on
    const session = ctx.db.prepare('SELECT stripe_checkout_session_id AS s FROM orders WHERE id = ?').get(last.id) as { s: string };
    resetPage();
    window.history.replaceState({}, '', `/shop/dev-pay.html?session=${session.s}`);
    bindFetch(ctx.app);
    await loadScript('shop/dev-pay');
    await waitFor(() => expect(text()).toContain('Pay $55.00 (simulated)'));
    button('Pay $55.00 (simulated)').click();
    await waitFor(() => expect(orderRow(ctx, last.id).status).toBe('paid'));
    expect(stock(ctx, tee.variants[0].id)).toEqual({ on_hand: 2, reserved: 0 });

    // The success page
    resetPage();
    localStorage.setItem('hc_last_order', JSON.stringify(last));
    window.history.replaceState({}, '', '/shop/success.html');
    bindFetch(ctx.app);
    await loadScript('shop/success');
    await waitFor(() => expect(text()).toContain('Payment received. Thank you!'));
    expect(text()).toContain('Order HC-000001');
    expect(text()).toContain('shopper@example.com');
  });

  it('success page without a remembered order points back to the shop', async () => {
    resetPage();
    window.history.replaceState({}, '', '/shop/success.html');
    await loadScript('shop/success');
    expect(text()).toContain('No recent order found');
  });

  it('shows a friendly error for an unknown product', async () => {
    await openShop('#/p/does-not-exist');
    await waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toContain('not found'));
  });
});
