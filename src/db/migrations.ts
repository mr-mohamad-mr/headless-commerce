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
];
