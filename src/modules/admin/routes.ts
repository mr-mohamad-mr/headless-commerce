import type { FastifyInstance } from 'fastify';
import { requireAdmin } from '../auth/routes.js';
import type { AdminService } from './service.js';

export async function adminRoutes(app: FastifyInstance, opts: { admin: AdminService }) {
  app.get('/admin/stats', async (req) => {
    requireAdmin(req);
    return opts.admin.stats();
  });
}
