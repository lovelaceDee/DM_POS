-- POS CORE SCHEMA (PostgreSQL)
-- Rules: money = integer centavos (never floats). Every business row has tenant_id.
-- Financial records are append-only: corrections are new rows (voids/refunds), never edits.
-- NOTE: verify required invoice fields and numbering rules against current BIR issuances before go-live.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE vat_type   AS ENUM ('vatable', 'vat_exempt', 'zero_rated');
CREATE TYPE user_role  AS ENUM ('owner', 'manager', 'cashier');
CREATE TYPE sale_status AS ENUM ('completed', 'voided');
CREATE TYPE discount_kind AS ENUM ('senior', 'pwd', 'promo', 'manual');
CREATE TYPE payment_method AS ENUM ('cash', 'card', 'gcash', 'maya', 'other');

-- ===== TENANCY =====
CREATE TABLE tenants (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  registered_name text NOT NULL,
  trade_name      text,
  tin             text NOT NULL,
  vat_registered  boolean NOT NULL DEFAULT false,
  compliance_mode text NOT NULL DEFAULT 'bir' CHECK (compliance_mode IN ('bir','basic')),
  address         text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  address     text NOT NULL,
  branch_code text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE terminals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  branch_id     uuid NOT NULL REFERENCES branches(id),
  name          text NOT NULL,
  machine_id    text,            -- BIR machine identification number
  serial_no     text,
  permit_no     text,            -- BIR permit to use (PTU)
  last_invoice_no bigint NOT NULL DEFAULT 0,  -- sequential, no gaps
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL,
  role       user_role NOT NULL,
  pin_hash   text NOT NULL,
  active     boolean NOT NULL DEFAULT true
);

-- Modules switched on per tenant (restaurant, expiry_tracking, loyalty, ...)
CREATE TABLE feature_flags (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  module    text NOT NULL,
  enabled   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, module)
);

-- ===== CATALOG =====
CREATE TABLE categories (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name      text NOT NULL
);

CREATE TABLE products (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  category_id  uuid REFERENCES categories(id),
  sku          text,
  barcode      text,
  name         text NOT NULL,
  price_centavos bigint NOT NULL CHECK (price_centavos >= 0),  -- VAT-inclusive selling price
  vat_type     vat_type NOT NULL DEFAULT 'vatable',
  unit         text NOT NULL DEFAULT 'pc',
  is_weighed   boolean NOT NULL DEFAULT false,
  attributes   jsonb NOT NULL DEFAULT '{}',   -- module-specific data (variants, expiry rules, etc.)
  active       boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, sku),
  UNIQUE (tenant_id, barcode)
);

-- ===== INVENTORY (append-only ledger; stock = sum of movements) =====
CREATE TABLE stock_movements (
  id         bigserial PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  branch_id  uuid NOT NULL REFERENCES branches(id),
  product_id uuid NOT NULL REFERENCES products(id),
  qty_change numeric(12,3) NOT NULL,          -- negative for sales
  reason     text NOT NULL,                   -- sale, receive, adjust, void, transfer
  ref_id     uuid,                            -- e.g. sale id
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===== SALES =====
CREATE TABLE sales (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  terminal_id    uuid NOT NULL REFERENCES terminals(id),
  cashier_id     uuid NOT NULL REFERENCES users(id),
  invoice_no     bigint NOT NULL,
  status         sale_status NOT NULL DEFAULT 'completed',
  vatable_sales_centavos     bigint NOT NULL,
  vat_exempt_sales_centavos  bigint NOT NULL,
  zero_rated_sales_centavos  bigint NOT NULL,
  vat_amount_centavos        bigint NOT NULL,
  discount_total_centavos    bigint NOT NULL DEFAULT 0,
  total_centavos             bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (terminal_id, invoice_no)
);

CREATE TABLE sale_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id        uuid NOT NULL REFERENCES sales(id),
  product_id     uuid NOT NULL REFERENCES products(id),
  name_snapshot  text NOT NULL,               -- price/name at time of sale
  qty            numeric(12,3) NOT NULL CHECK (qty > 0),
  unit_price_centavos bigint NOT NULL,
  vat_type       vat_type NOT NULL,
  line_total_centavos bigint NOT NULL
);

CREATE TABLE sale_discounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id       uuid NOT NULL REFERENCES sales(id),
  kind          discount_kind NOT NULL,
  amount_centavos bigint NOT NULL,
  customer_name text,                         -- required for senior/PWD
  customer_id_no text                         -- senior/PWD ID number
);

CREATE TABLE payments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id    uuid NOT NULL REFERENCES sales(id),
  method     payment_method NOT NULL,
  amount_centavos bigint NOT NULL,
  reference  text
);

-- Voids are separate records, never edits to the original sale
CREATE TABLE voids (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id    uuid NOT NULL REFERENCES sales(id),
  approved_by uuid NOT NULL REFERENCES users(id),
  reason     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===== AUDIT LOG =====
CREATE TABLE audit_log (
  id         bigserial PRIMARY KEY,
  tenant_id  uuid NOT NULL,
  user_id    uuid,
  action     text NOT NULL,
  detail     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ===== APPEND-ONLY ENFORCEMENT =====
CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only', TG_TABLE_NAME;
END; $$ LANGUAGE plpgsql;

CREATE TRIGGER sale_items_immutable BEFORE UPDATE OR DELETE ON sale_items
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER payments_immutable BEFORE UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER stock_immutable BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER sales_no_delete BEFORE DELETE ON sales
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Useful indexes
CREATE INDEX ON products (tenant_id, barcode);
CREATE INDEX ON sales (tenant_id, branch_id, created_at);
CREATE INDEX ON stock_movements (tenant_id, branch_id, product_id);

-- ===== REFUNDS (same as db/migrations/002_refunds.sql) =====
ALTER TABLE terminals ADD COLUMN IF NOT EXISTS last_refund_no bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS refunds (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  branch_id     uuid NOT NULL REFERENCES branches(id),
  terminal_id   uuid NOT NULL REFERENCES terminals(id),
  sale_id       uuid NOT NULL REFERENCES sales(id),
  refund_no     bigint NOT NULL,               -- sequential per terminal, like invoice numbers
  approved_by   uuid NOT NULL REFERENCES users(id),
  reason        text NOT NULL,
  method        payment_method NOT NULL,       -- how the money went back
  vatable_sales_centavos     bigint NOT NULL,
  vat_exempt_sales_centavos  bigint NOT NULL,
  zero_rated_sales_centavos  bigint NOT NULL,
  vat_amount_centavos        bigint NOT NULL,
  discount_total_centavos    bigint NOT NULL DEFAULT 0,  -- Senior/PWD discount taken back
  total_centavos             bigint NOT NULL CHECK (total_centavos >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (terminal_id, refund_no)
);
CREATE TABLE IF NOT EXISTS refund_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id     uuid NOT NULL REFERENCES refunds(id),
  sale_item_id  uuid NOT NULL REFERENCES sale_items(id),
  product_id    uuid NOT NULL REFERENCES products(id),
  qty           numeric(12,3) NOT NULL CHECK (qty > 0),
  restock       boolean NOT NULL,              -- true: back on the shelf, false: damaged / written off
  vatable_sales_centavos     bigint NOT NULL,
  vat_exempt_sales_centavos  bigint NOT NULL,
  zero_rated_sales_centavos  bigint NOT NULL,
  vat_amount_centavos        bigint NOT NULL,
  discount_total_centavos    bigint NOT NULL DEFAULT 0,
  total_centavos             bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS refunds_sale_idx ON refunds (sale_id);
CREATE INDEX IF NOT EXISTS refunds_tenant_time_idx ON refunds (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS refund_items_item_idx ON refund_items (sale_item_id);

-- Append-only, like sales records.
DROP TRIGGER IF EXISTS refunds_immutable ON refunds;
CREATE TRIGGER refunds_immutable BEFORE UPDATE OR DELETE ON refunds FOR EACH ROW EXECUTE FUNCTION forbid_change();
DROP TRIGGER IF EXISTS refund_items_immutable ON refund_items;
CREATE TRIGGER refund_items_immutable BEFORE UPDATE OR DELETE ON refund_items FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- 003: end-of-day cash close
-- End-of-day / shift close (cash count). Safe to run more than once.
-- Run on every database:  psql pos -f db/migrations/003_day_close.sql   (and pos_test)
ALTER TABLE terminals ADD COLUMN IF NOT EXISTS last_close_no bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS day_closes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  branch_id     uuid NOT NULL REFERENCES branches(id),
  terminal_id   uuid NOT NULL REFERENCES terminals(id),
  close_no      bigint NOT NULL,                 -- sequential per terminal
  period_start  timestamptz,                     -- null for the first close: everything before it
  period_end    timestamptz NOT NULL,            -- each period starts exactly where the last one ended
  opening_float_centavos   bigint NOT NULL,      -- cash left in the drawer by the previous close
  cash_sales_centavos      bigint NOT NULL,
  cash_voided_centavos     bigint NOT NULL,
  cash_refunds_centavos    bigint NOT NULL,
  expected_cash_centavos   bigint NOT NULL,
  counted_cash_centavos    bigint NOT NULL CHECK (counted_cash_centavos >= 0),
  difference_centavos      bigint NOT NULL,      -- counted minus expected (negative = short)
  left_in_drawer_centavos  bigint NOT NULL CHECK (left_in_drawer_centavos >= 0),
  closed_by     uuid NOT NULL REFERENCES users(id),
  note          text,
  summary       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (terminal_id, close_no)
);
CREATE INDEX IF NOT EXISTS day_closes_terminal_idx ON day_closes (terminal_id, close_no DESC);
DROP TRIGGER IF EXISTS day_closes_immutable ON day_closes;
CREATE TRIGGER day_closes_immutable BEFORE UPDATE OR DELETE ON day_closes FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- Time-range lookups for the close
CREATE INDEX IF NOT EXISTS sales_terminal_time_idx ON sales (terminal_id, created_at);
CREATE INDEX IF NOT EXISTS voids_time_idx ON voids (created_at);

-- 004: low-stock warnings
-- Low-stock warnings: optional per-product reorder level (NULL = do not track).
ALTER TABLE products ADD COLUMN IF NOT EXISTS reorder_level numeric(12,3)
  CHECK (reorder_level IS NULL OR reorder_level >= 0);

-- includes-migrations-through: 004_reorder_level.sql
