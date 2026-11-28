-- ============================================================
-- MediChain PostgreSQL schema
-- ------------------------------------------------------------
-- Apply it (and copy the data/ folder in) with:
--     node scripts/db-setup.js
-- Re-running is safe: it recreates these tables. Your data stays
-- in data/*.json, and db-setup copies it back in.
--
-- The app reads and writes these tables when USE_DATABASE=true
-- (see lib/pgStore.ts). Without PostgreSQL it uses data/*.json.
-- ============================================================

-- Old tables from earlier versions of this schema
DROP TABLE IF EXISTS analytics, scans, transfers, batches CASCADE;
-- Current tables
DROP TABLE IF EXISTS chain_receipts, wallet_links, ledger_entries, tracking_events,
                     product_batches, products, users, companies CASCADE;

-- Organisations on the supply chain (built-in demo companies + signed-up ones)
CREATE TABLE companies (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_name  TEXT UNIQUE NOT NULL,
  company_type  TEXT,            -- Manufacturer, Distributor, Pharmacy, Hospital, ...
  location      TEXT,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Accounts created through Sign up (the six demo accounts are built into the app)
CREATE TABLE users (
  pos           BIGSERIAL,                  -- keeps sign-up order
  id            TEXT PRIMARY KEY,           -- e.g. local-mv0xib2w (used inside login tokens)
  company_id    UUID REFERENCES companies(id) ON DELETE SET NULL,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,              -- bcrypt, never the plain password
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL,              -- manufacturer, distributor, vendor, hospital, customer
  company       TEXT,                       -- organisation name, as shown in the app
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Medicines (one row per name + SKU, filled when batches are created)
CREATE TABLE products (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_name     TEXT NOT NULL,
  product_category TEXT,
  sku              TEXT,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);
CREATE UNIQUE INDEX idx_products_name_sku ON products (product_name, (COALESCE(sku, '')));

-- Batches created in the app
CREATE TABLE product_batches (
  pos                  BIGSERIAL,
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id             TEXT UNIQUE NOT NULL,
  product_id           UUID REFERENCES products(id) ON DELETE SET NULL,
  product_name         TEXT,
  product_category     TEXT,
  sku                  TEXT,
  manufacturer_name    TEXT,
  manufacturer_address TEXT,
  quantity             INTEGER,
  production_date      TEXT,
  expiry_date          TEXT,
  origin_location      TEXT,
  status               TEXT,
  trust_score          INTEGER,
  created_by           TEXT,               -- email of the account that created it
  created_at           TEXT,
  data                 JSONB NOT NULL,     -- the exact record the app saved
  saved_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at           TIMESTAMPTZ DEFAULT NOW()
);

-- The hash-linked shipment ledger. Each entry stores the SHA-256 hash
-- of the entry before it (prev_hash), so editing any row is detected.
-- "at" is kept as text exactly as written, because it is part of the hash.
CREATE TABLE ledger_entries (
  seq        INTEGER PRIMARY KEY,
  type       TEXT NOT NULL CHECK (type IN ('SENT', 'RECEIVED')),
  batch_id   TEXT NOT NULL,
  from_party TEXT NOT NULL,
  from_type  TEXT NOT NULL,
  to_party   TEXT NOT NULL,
  to_type    TEXT NOT NULL,
  location   TEXT NOT NULL DEFAULT '',
  at         TEXT NOT NULL,
  signed_by  TEXT,                 -- email of the account that signed the entry
  ref        TEXT,                 -- for RECEIVED: the shipment being confirmed
  prev_hash  CHAR(64) NOT NULL,
  hash       CHAR(64) NOT NULL UNIQUE
);
CREATE INDEX idx_ledger_batch ON ledger_entries (batch_id);

-- Readable history of each batch (created, shipped, received). For viewing
-- in pgAdmin; the app's checks use ledger_entries.
CREATE TABLE tracking_events (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id           TEXT NOT NULL,
  event_type         TEXT NOT NULL,    -- CREATED, TRANSFERRED, RECEIVED
  actor_name         TEXT,
  stage              TEXT,
  location           TEXT,
  at                 TEXT,
  ledger_seq         INTEGER,
  signed_by          TEXT,
  metadata           JSONB,
  blockchain_tx_hash TEXT,
  is_anomaly         BOOLEAN DEFAULT FALSE,
  recorded_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_tracking_batch ON tracking_events (batch_id);

-- Company wallet links and the admin's on-chain approvals
CREATE TABLE wallet_links (
  pos         INTEGER NOT NULL,       -- keeps the app's order
  company     TEXT NOT NULL,
  role        TEXT NOT NULL,
  address     TEXT NOT NULL,
  source      TEXT NOT NULL,          -- app or file
  linked_by   TEXT,
  linked_at   TEXT,
  approved_tx TEXT,
  approved_at TEXT
);
CREATE UNIQUE INDEX idx_wallet_company ON wallet_links (LOWER(company));

-- Public blockchain (Sepolia) transactions linked to batches and shipments
CREATE TABLE chain_receipts (
  pos      BIGSERIAL,
  key      TEXT PRIMARY KEY,          -- batch:<id> or shipment:<seq>
  tx_hash  TEXT NOT NULL,
  network  TEXT,
  chain_id INTEGER,
  at       TEXT
);

-- Keep updated_at current
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_companies_updated_at BEFORE UPDATE ON companies FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_products_updated_at BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_product_batches_updated_at BEFORE UPDATE ON product_batches FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
