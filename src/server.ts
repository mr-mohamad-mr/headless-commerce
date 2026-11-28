import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { migrate, openDatabase } from './db/index.js';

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
  const db = openDatabase(config.DATABASE_PATH);
  const applied = migrate(db);
  const app = buildApp({
    config,
    db,
    logger: {
      level: config.NODE_ENV === 'production' ? 'info' : 'debug',
      redact: ['req.headers.authorization', 'req.headers["x-cart-token"]', 'req.headers["stripe-signature"]'],
    },
  });
  if (applied.length) app.log.info({ applied }, 'migrations applied');
  if (config.ADMIN_EMAIL && config.ADMIN_PASSWORD) {
    const result = await app.services.auth.ensureAdmin(config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
    app.log.info({ email: config.ADMIN_EMAIL, result }, 'admin bootstrap');
  }

  // Backstop for missed `checkout.session.expired` webhooks: release stale reservations.
  const sweeper = setInterval(() => {
    app.services.orders
      .sweep()
      .then((r) => r.expired.length && app.log.info({ expired: r.expired }, 'released stale reservations'))
      .catch((err) => app.log.error({ err }, 'reservation sweep failed'));
  }, 60_000);
  sweeper.unref();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    clearInterval(sweeper);
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

void main();
