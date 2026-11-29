import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Pages are same-origin only: no inline script or style, no third-party hosts, no framing. */
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Finds ./public whether running from src/ (tsx) or a compiled dist/src/ tree. */
export function findPublicDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'public');
    if (existsSync(join(candidate, 'shop', 'index.html'))) return candidate;
    dir = resolve(dir, '..');
  }
  return null;
}

/** Serves the admin dashboard at /admin/ and the reference storefront at /shop/. */
export async function staticPlugin(app: FastifyInstance, opts: { publicDir: string }) {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('content-security-policy', CSP);
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    // Revalidate on every load: these files change with deployments and are tiny.
    reply.header('cache-control', 'no-cache');
    return payload;
  });
  for (const name of ['admin', 'shop']) {
    await app.register(
      async (scope) => {
        await scope.register(fastifyStatic, { root: join(opts.publicDir, name), prefix: `/${name}/`, index: 'index.html', dotfiles: 'deny', cacheControl: false });
        scope.get(`/${name}`, async (_req, reply) => reply.redirect(`/${name}/`, 301));
      },
      {},
    );
  }
  app.get('/', async (_req, reply) => reply.redirect('/shop/', 302));
}
