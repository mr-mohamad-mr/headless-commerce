import { buildApp } from '../app.js';
import { ConfigError, loadConfig } from '../config.js';
import { migrate, openDatabase } from '../db/index.js';
import { DevGateway } from '../modules/payments/dev-gateway.js';
import { DEMO_CUSTOMER, seedDemo } from '../seed.js';

/** `npm run seed` — loads demo data into DATABASE_PATH. Refuses to run in production. */
async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  if (config.NODE_ENV === 'production') {
    console.error('Refusing to seed demo data when NODE_ENV=production.');
    process.exit(1);
  }
  const db = openDatabase(config.DATABASE_PATH);
  migrate(db);
  // Always the in-memory dev gateway: seeding must never reach Stripe, even if a test key is configured.
  const app = buildApp({ config, db, gateway: new DevGateway(config.PUBLIC_BASE_URL), publicDir: null });
  await app.ready();
  const result = await seedDemo(app);
  if (result.skipped) {
    console.log('Demo data already present; nothing changed.');
  } else {
    console.log(`Seeded ${result.categories} categories, ${result.products} products, orders: ${JSON.stringify(result.orders)}.`);
    console.log(`Demo customer: ${DEMO_CUSTOMER.email} / ${DEMO_CUSTOMER.password}`);
  }
  await app.close();
  db.close();
}

void main();
