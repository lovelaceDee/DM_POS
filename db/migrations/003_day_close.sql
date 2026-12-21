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
