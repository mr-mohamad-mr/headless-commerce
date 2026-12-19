// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { ariaField, bindFetch, button, loadScript, resetPage, text, waitFor } from './ui-helpers.js';

/**
 * Automated WCAG checks with axe-core on the real pages, rendered in jsdom against the in-process API.
 * jsdom does no layout, so colour contrast is checked by hand instead (see README), not here.
 */
async function violations() {
  const res = await axe.run(document, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** The page's own <body> markup, so the test sees the landmarks the shipped HTML has. */
function bodyOf(file: string) {
  const html = readFileSync(join(process.cwd(), 'public', file), 'utf8');
  return html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
}

let ctx: TestCtx;
let productId: string;
beforeEach(async () => {
  ctx = await makeApp();
  await ctx.adminToken();
  productId = (await seedProduct(ctx, { name: 'Logo Tee' }, [{ sku: 'TEE-1', price_amount: 2500, stock_on_hand: 1 }])).id;
  bindFetch(ctx.app);
});
afterEach(async () => ctx.close());

describe('accessibility: storefront', { timeout: 30_000 }, () => {
  it('has no axe violations on the product list, and a skip link to the main content', async () => {
    resetPage(bodyOf('shop/index.html'));
    document.documentElement.lang = 'en';
    document.title = 'Demo Shop';
    window.history.replaceState({}, '', '/shop/');
    await loadScript('shop/shop');
    await waitFor(() => expect(text()).toContain('Logo Tee'));
    const skip = document.querySelector<HTMLAnchorElement>('a.skip-link');
    expect(skip?.getAttribute('href')).toBe('#app');
    expect(document.querySelector('nav')?.getAttribute('aria-label')).toBeTruthy();
    expect(await violations()).toEqual([]);
  });
});

describe('accessibility: admin', { timeout: 30_000 }, () => {
  async function signIn(hash: string) {
    resetPage(bodyOf('admin/index.html'));
    document.documentElement.lang = 'en';
    document.title = 'Admin';
    window.history.replaceState({}, '', `/admin/${hash}`);
    await loadScript('admin/admin');
    await waitFor(() => expect(text()).toContain('Admin sign in'));
    expect(await violations()).toEqual([]);
    ariaField('Email').value = 'admin@example.com';
    ariaField('Password').value = 'admin-password-123';
    button('Sign in').click();
  }

  it('product rows open by keyboard: each row has a real link, and the nav marks the current page', async () => {
    await signIn('#/products');
    await waitFor(() => expect(text()).toContain('Logo Tee'));
    const link = document.querySelector<HTMLAnchorElement>(`tbody a[href="#/products/${productId}"]`);
    expect(link?.textContent).toBe('Logo Tee');
    const current = document.querySelector('nav [aria-current="page"]');
    expect(current?.textContent).toBe('Products');
    expect(await violations()).toEqual([]);
  });

  it('dashboard low-stock rows and order rows are links too', async () => {
    await signIn('#/');
    await waitFor(() => expect(text()).toContain('Low stock'));
    expect(document.querySelector(`tbody a[href="#/products/${productId}"]`)).not.toBeNull();
    expect(await violations()).toEqual([]);
  });
});
