export interface Migration {
  id: number;
  name: string;
  sql: string;
}

/**
 * Forward-only, append-only migrations. Money is stored as INTEGER minor units,
 * timestamps as ISO-8601 UTC strings (lexicographically sortable).
 */
export const migrations: Migration[] = [
  {
    id: 1,
    name: 'core_catalogue_users_carts',
    sql: `
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('customer', 'admin')),
  name          TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE categories (
  id         TEXT PRIMARY KEY,
  slug       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  parent_id  TEXT REFERENCES categories(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE products (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL CHECK (status IN ('draft', 'active', 'archived')),
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX products_status_created ON products (status, created_at DESC, id DESC);
CREATE INDEX products_category ON products (category_id);

CREATE TABLE variants (
  id             TEXT PRIMARY KEY,
  product_id     TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku            TEXT NOT NULL UNIQUE COLLATE NOCASE,
  title          TEXT NOT NULL,
  price_amount   INTEGER NOT NULL CHECK (price_amount >= 0),
  currency       TEXT NOT NULL,
  stock_on_hand  INTEGER NOT NULL DEFAULT 0 CHECK (stock_on_hand >= 0),
  stock_reserved INTEGER NOT NULL DEFAULT 0 CHECK (stock_reserved >= 0 AND stock_reserved <= stock_on_hand),
  attributes     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(attributes)),
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  position       INTEGER NOT NULL DEFAULT 0,
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX variants_product ON variants (product_id, position);

CREATE TABLE carts (
  id         TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE,
  user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  currency   TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('open', 'converted', 'merged')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX carts_one_open_per_user ON carts (user_id) WHERE status = 'open' AND user_id IS NOT NULL;

CREATE TABLE cart_items (
  cart_id    TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  variant_id TEXT NOT NULL REFERENCES variants(id) ON DELETE RESTRICT,
  quantity   INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 999),
  added_at   TEXT NOT NULL,
  PRIMARY KEY (cart_id, variant_id)
);
`,
  },
  {
    id: 2,
    name: 'orders_payments_webhooks',
    sql: `
CREATE TABLE orders (
  id                         TEXT PRIMARY KEY,
  seq                        INTEGER NOT NULL UNIQUE,
  number                     TEXT NOT NULL UNIQUE,
  user_id                    TEXT REFERENCES users(id) ON DELETE SET NULL,
  cart_id                    TEXT NOT NULL REFERENCES carts(id),
  email                      TEXT NOT NULL,
  status                     TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'fulfilled', 'cancelled', 'expired', 'refunded')),
  currency                   TEXT NOT NULL,
  subtotal                   INTEGER NOT NULL CHECK (subtotal >= 0),
  tax                        INTEGER NOT NULL CHECK (tax >= 0),
  total                      INTEGER NOT NULL CHECK (total = subtotal + tax),
  access_token_hash          TEXT NOT NULL,
  stripe_checkout_session_id TEXT UNIQUE,
  stripe_payment_intent_id   TEXT,
  checkout_url               TEXT,
  reservation_expires_at     TEXT NOT NULL,
  stock_state                TEXT NOT NULL CHECK (stock_state IN ('reserved', 'committed', 'released', 'restocked')),
  attention                  TEXT,
  paid_at                    TEXT,
  fulfilled_at               TEXT,
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL
);
CREATE INDEX orders_user_created ON orders (user_id, created_at DESC, id DESC);
CREATE INDEX orders_status_created ON orders (status, created_at DESC, id DESC);
CREATE INDEX orders_created ON orders (created_at DESC, id DESC);
CREATE INDEX orders_pending_expiry ON orders (reservation_expires_at) WHERE status = 'pending_payment';
CREATE INDEX orders_payment_intent ON orders (stripe_payment_intent_id);

-- Line snapshots: an order never changes when the catalogue does.
CREATE TABLE order_items (
  order_id     TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  variant_id   TEXT NOT NULL REFERENCES variants(id) ON DELETE RESTRICT,
  sku          TEXT NOT NULL,
  product_name TEXT NOT NULL,
  title        TEXT NOT NULL,
  unit_amount  INTEGER NOT NULL CHECK (unit_amount >= 0),
  quantity     INTEGER NOT NULL CHECK (quantity >= 1),
  line_total   INTEGER NOT NULL CHECK (line_total = unit_amount * quantity),
  PRIMARY KEY (order_id, variant_id)
);

-- Append-only audit trail of status changes.
CREATE TABLE order_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  reason      TEXT NOT NULL,
  actor       TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX order_events_order ON order_events (order_id, id);

-- Webhook de-duplication: Stripe delivers at-least-once.
CREATE TABLE stripe_events (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  received_at  TEXT NOT NULL,
  processed_at TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  outcome      TEXT,
  error        TEXT
);

-- Idempotent POST /checkout: same key + same body replays the stored response.
CREATE TABLE idempotency_keys (
  scope        TEXT NOT NULL,
  key          TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code  INTEGER,
  response     TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);
`,
  },
];
