import type { Deps } from '../../context.js';
import { isoNow } from '../../context.js';
import { conflict, unauthorized } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { issueToken, type Role } from '../../lib/tokens.js';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: Role;
  name: string | null;
  created_at: string;
}

export interface PublicUser {
  id: string;
  email: string;
  role: Role;
  name: string | null;
  created_at: string;
}

export const toPublicUser = (u: UserRow): PublicUser => ({
  id: u.id,
  email: u.email,
  role: u.role,
  name: u.name,
  created_at: u.created_at,
});

export class AuthService {
  private dummyHash: Promise<string> | undefined;

  constructor(private readonly deps: Deps) {}

  findById(id: string): UserRow | undefined {
    return this.deps.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  }

  findByEmail(email: string): UserRow | undefined {
    return this.deps.db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim()) as UserRow | undefined;
  }

  async createUser(email: string, password: string, role: Role, name: string | null = null): Promise<UserRow> {
    const normalized = email.trim().toLowerCase();
    if (this.findByEmail(normalized)) throw conflict('email_taken', 'An account with this email already exists');
    const hash = await hashPassword(password, this.deps.passwordCost);
    const row: UserRow = { id: newId('usr'), email: normalized, password_hash: hash, role, name, created_at: isoNow(this.deps) };
    try {
      this.deps.db
        .prepare('INSERT INTO users (id, email, password_hash, role, name, created_at) VALUES (@id, @email, @password_hash, @role, @name, @created_at)')
        .run(row);
    } catch (err) {
      // Lost a race with a concurrent registration for the same email.
      if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') {
        throw conflict('email_taken', 'An account with this email already exists');
      }
      throw err;
    }
    return row;
  }

  /** Same error and similar timing for unknown email and wrong password (no account enumeration). */
  async authenticate(email: string, password: string): Promise<UserRow> {
    const user = this.findByEmail(email);
    if (!user) {
      this.dummyHash ??= hashPassword('dummy-password-for-timing', this.deps.passwordCost);
      await verifyPassword(password, await this.dummyHash);
      throw unauthorized('Invalid email or password');
    }
    if (!(await verifyPassword(password, user.password_hash))) throw unauthorized('Invalid email or password');
    return user;
  }

  tokenFor(user: Pick<UserRow, 'id' | 'role'>): { access_token: string; token_type: 'Bearer'; expires_in: number } {
    const ttl = this.deps.config.JWT_TTL_SECONDS;
    return {
      access_token: issueToken(user.id, user.role, this.deps.config.JWT_SECRET, ttl, this.deps.clock().getTime()),
      token_type: 'Bearer',
      expires_in: ttl,
    };
  }

  /** Bootstraps the admin from ADMIN_EMAIL/ADMIN_PASSWORD. Never overwrites or promotes an existing account. */
  async ensureAdmin(email: string, password: string): Promise<'created' | 'exists'> {
    const existing = this.findByEmail(email);
    if (existing) {
      if (existing.role !== 'admin') {
        throw new Error(`ADMIN_EMAIL ${email} belongs to a non-admin account; refusing to promote it automatically`);
      }
      return 'exists';
    }
    await this.createUser(email, password, 'admin', 'Administrator');
    return 'created';
  }
}
