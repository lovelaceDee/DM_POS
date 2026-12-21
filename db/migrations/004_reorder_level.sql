-- Low-stock warnings: optional per-product reorder level (NULL = do not track).
ALTER TABLE products ADD COLUMN IF NOT EXISTS reorder_level numeric(12,3)
  CHECK (reorder_level IS NULL OR reorder_level >= 0);
