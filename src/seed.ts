import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import type { VariantInput } from './modules/catalog/service.js';

export const DEMO_CUSTOMER = { email: 'demo.customer@example.com', password: 'demo-customer-password' } as const;

interface DemoProduct {
  name: string;
  category: string;
  description: string;
  variants: VariantInput[];
}

const CATEGORIES: Array<{ name: string; parent?: string }> = [
  { name: 'Apparel' },
  { name: 'T-Shirts', parent: 'Apparel' },
  { name: 'Hoodies', parent: 'Apparel' },
  { name: 'Home' },
  { name: 'Drinkware', parent: 'Home' },
  { name: 'Stationery' },
];

const sizes = (prefix: string, price: number, stock: number[]): VariantInput[] =>
  ['S', 'M', 'L'].map((s, i) => ({ sku: `${prefix}-${s}`, title: s, price_amount: price, stock_on_hand: stock[i] ?? 0, attributes: { size: s } }));

const PRODUCTS: DemoProduct[] = [
  { name: 'Classic Tee', category: 'T-Shirts', description: 'Midweight organic cotton tee, relaxed fit.', variants: sizes('TEE-CLASSIC', 2400, [25, 40, 18]) },
  { name: 'Pocket Tee', category: 'T-Shirts', description: 'Cotton tee with a chest pocket.', variants: sizes('TEE-POCKET', 2600, [12, 3, 0]) },
  { name: 'Logo Hoodie', category: 'Hoodies', description: 'Heavyweight fleece hoodie.', variants: sizes('HOOD-LOGO', 5900, [8, 14, 6]) },
  { name: 'Zip Hoodie', category: 'Hoodies', description: 'Full-zip hoodie with kangaroo pockets.', variants: sizes('HOOD-ZIP', 6400, [10, 2, 9]) },
  {
    name: 'Ceramic Mug',
    category: 'Drinkware',
    description: '350 ml stoneware mug, dishwasher safe.',
    variants: [
      { sku: 'MUG-WHITE', title: 'White', price_amount: 1400, stock_on_hand: 60, attributes: { colour: 'white' } },
      { sku: 'MUG-BLACK', title: 'Black', price_amount: 1400, stock_on_hand: 4, attributes: { colour: 'black' } },
    ],
  },
  { name: 'Steel Bottle', category: 'Drinkware', description: 'Insulated 500 ml bottle, keeps drinks cold for 24 hours.', variants: [{ sku: 'BOTTLE-500', title: 'Default', price_amount: 2800, stock_on_hand: 30 }] },
  { name: 'Linen Cushion Cover', category: 'Home', description: '45 x 45 cm washed linen cover.', variants: [{ sku: 'CUSHION-45', title: 'Default', price_amount: 1900, stock_on_hand: 22 }] },
  { name: 'Dot Grid Notebook', category: 'Stationery', description: 'A5, 160 pages, lay-flat binding.', variants: [{ sku: 'NOTE-A5', title: 'Default', price_amount: 1200, stock_on_hand: 80 }] },
  { name: 'Fountain Pen', category: 'Stationery', description: 'Steel nib, converter included.', variants: [{ sku: 'PEN-FOUNT', title: 'Default', price_amount: 3500, stock_on_hand: 5 }] },
  { name: 'Desk Mat', category: 'Stationery', description: '80 x 40 cm felt desk mat.', variants: [{ sku: 'MAT-80', title: 'Default', price_amount: 3900, stock_on_hand: 15 }] },
  { name: 'Sticker Pack', category: 'Stationery', description: 'Ten vinyl stickers.', variants: [{ sku: 'STICKERS-10', title: 'Default', price_amount: 600, stock_on_hand: 200 }] },
  { name: 'Prototype Cap (draft)', category: 'Apparel', description: 'Not published yet: visible to admins only.', variants: [{ sku: 'CAP-PROTO', title: 'Default', price_amount: 2200, stock_on_hand: 0 }] },
];

export interface SeedResult {
  skipped: boolean;
  categories: number;
  products: number;
  orders: Record<string, number>;
}

/**
 * Loads demo data through the same services the API uses, so every invariant (stock reservation,
 * order state machine, totals) holds for it too. Idempotent: if the demo catalogue exists, nothing is touched.
 * `app` must have a payment gateway that never leaves the machine (the dev gateway), never a Stripe client.
 */
export async function seedDemo(app: FastifyInstance): Promise<SeedResult> {
  const { catalog, auth, carts, orders } = app.services;
  if (catalog.getProductRow('classic-tee')) return { skipped: true, categories: 0, products: 0, orders: {} };

  const categoryIds = new Map<string, string>();
  for (const c of CATEGORIES) {
    const row = catalog.createCategory({ name: c.name, parent_id: c.parent ? categoryIds.get(c.parent) ?? null : null });
    categoryIds.set(c.name, row.id);
  }
  const variantBySku = new Map<string, string>();
  for (const p of PRODUCTS) {
    const draft = p.name.endsWith('(draft)');
    const row = catalog.createProduct({
      name: p.name,
      description: p.description,
      status: draft ? 'draft' : 'active',
      category_id: categoryIds.get(p.category) ?? null,
      variants: p.variants,
    });
    for (const v of catalog.variantsFor([row.id]).get(row.id) ?? []) variantBySku.set(v.sku, v.id);
  }

  if (!auth.findByEmail(DEMO_CUSTOMER.email)) await auth.createUser(DEMO_CUSTOMER.email, DEMO_CUSTOMER.password, 'customer', 'Demo Customer');

  const counts: Record<string, number> = {};
  const place = async (email: string, lines: Array<[string, number]>, end: 'pending' | 'paid' | 'fulfilled' | 'cancelled' | 'refunded') => {
    const { cart, token } = carts.createGuestCart();
    for (const [sku, qty] of lines) carts.addItem(cart, variantBySku.get(sku) as string, qty);
    const res = await orders.checkout(cart.id, { token }, { email }, `seed-${randomBytes(8).toString('hex')}`);
    const orderId = ((res.body as { order: { id: string } }).order).id;
    if (end !== 'pending' && end !== 'cancelled') {
      const order = orders.require(orderId);
      orders.handleStripeEvent({
        id: `evt_test_seed_${randomBytes(8).toString('hex')}`,
        type: 'checkout.session.completed',
        livemode: false,
        data: {
          object: {
            id: order.stripe_checkout_session_id,
            object: 'checkout.session',
            payment_status: 'paid',
            status: 'complete',
            amount_total: order.total,
            currency: order.currency,
            client_reference_id: order.id,
            metadata: { order_id: order.id },
            payment_intent: `pi_test_seed_${randomBytes(8).toString('hex')}`,
          },
        },
      });
      if (end === 'fulfilled') orders.fulfil(orderId);
      if (end === 'refunded') await orders.cancel(orderId);
    }
    if (end === 'cancelled') await orders.cancel(orderId);
    counts[end] = (counts[end] ?? 0) + 1;
  };

  await place('ada@example.com', [['TEE-CLASSIC-M', 2], ['MUG-WHITE', 1]], 'fulfilled');
  await place('grace@example.com', [['HOOD-LOGO-L', 1]], 'fulfilled');
  await place('linus@example.com', [['PEN-FOUNT', 1], ['NOTE-A5', 3]], 'paid');
  await place('margaret@example.com', [['BOTTLE-500', 2]], 'paid');
  await place('alan@example.com', [['MAT-80', 1]], 'refunded');
  await place('barbara@example.com', [['STICKERS-10', 4]], 'cancelled');
  await place('ken@example.com', [['CUSHION-45', 1]], 'pending');

  return { skipped: false, categories: CATEGORIES.length, products: PRODUCTS.length, orders: counts };
}
