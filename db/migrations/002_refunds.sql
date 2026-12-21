-- Refunds and returns. Safe to run more than once.
-- Run on every database:  psql pos -f db/migrations/002_refunds.sql   (and pos_test)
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
