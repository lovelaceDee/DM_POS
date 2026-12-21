import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { PUBLIC, MANAGER_UP } from './auth.js';
import { SaleError } from './sales.js';
import { loadTenantTax } from './mode.js';

// ---------- input shapes (money is always integer centavos) ----------
const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
const code = z.preprocess(blank, z.string().trim().max(60).nullable().optional());
const vatType = z.enum(['vatable', 'vat_exempt', 'zero_rated']);

export const NewProduct = z.object({
  name: z.string().trim().min(1).max(120),
  priceCentavos: z.number().int().min(0).max(100_000_000),
  vatType: vatType.default('vatable'),
  barcode: code, sku: code,
  unit: z.string().trim().min(1).max(12).default('pc'),
  isWeighed: z.boolean().default(false),
  initialStock: z.number().min(0).max(1_000_000).optional(),
  reorderLevel: z.number().min(0).max(1_000_000).nullable().optional(),
});
export const EditProduct = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  priceCentavos: z.number().int().min(0).max(100_000_000).optional(),
  vatType: vatType.optional(),
  barcode: code, sku: code,
  unit: z.string().trim().min(1).max(12).optional(),
  isWeighed: z.boolean().optional(),
  active: z.boolean().optional(),
  reorderLevel: z.number().min(0).max(1_000_000).nullable().optional(),
});
export const ReceiveStock = z.object({
  productId: z.string().uuid(), qty: z.number().positive().max(1_000_000), note: z.string().trim().max(200).optional(),
});
export const AdjustStock = z.object({
  productId: z.string().uuid(),
  qty: z.number().refine((n) => n !== 0 && Math.abs(n) <= 1_000_000, 'qty must be non-zero'),
  reason: z.string().trim().min(3).max(200),
});
export type NewProduct = z.infer<typeof NewProduct>;
export type EditProduct = z.infer<typeof EditProduct>;

// ---------- helpers ----------
const COLS = 'id, name, barcode, sku, price_centavos, vat_type, unit, is_weighed, active, reorder_level';
const lvl = (v: unknown) => (v == null ? null : Number(v));
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const shape = (r: any) => ({ ...r, price_centavos: Number(r.price_centavos), reorder_level: lvl(r.reorder_level) });

// 'out' = nothing left, 'low' = at or below the reorder level, 'ok' otherwise. Only products with a reorder level set (and still active) are watched.
export function stockStatus(active: boolean, stock: number, reorderLevel: number | null): 'ok' | 'low' | 'out' {
  if (!active || reorderLevel == null) return 'ok';
  if (stock <= 0) return 'out';
  return stock <= reorderLevel ? 'low' : 'ok';
}

function mapDbError(e: any): never {
  if (e?.code === '23505') throw new SaleError('That barcode or SKU is already used by another product');
  throw e;
}
async function branchOf(db: { query: (...a: any[]) => Promise<any> }, tenantId: string): Promise<string> {
  const r = await db.query(`SELECT branch_id FROM terminals WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [tenantId]);
  if (!r.rows[0]) throw new SaleError('No branch is set up for this store');
  return r.rows[0].branch_id;
}
const audit = (db: any, tenantId: string, userId: string, action: string, detail: unknown) =>
  db.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,$3,$4)`,
    [tenantId, userId, action, JSON.stringify(detail)]);

// ---------- operations ----------
export async function createProduct(pool: Pool, tenantId: string, userId: string, input: NewProduct) {
  const branchId = input.initialStock ? await branchOf(pool, tenantId) : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO products (tenant_id, name, price_centavos, vat_type, barcode, sku, unit, is_weighed, reorder_level)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${COLS}`,
      [tenantId, input.name, input.priceCentavos, input.vatType, input.barcode ?? null, input.sku ?? null, input.unit, input.isWeighed,
       input.reorderLevel == null ? null : round3(input.reorderLevel)]);
    const p = shape(r.rows[0]);
    if (input.initialStock && branchId) {
      await client.query(
        `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change, reason, created_by)
         VALUES ($1,$2,$3,$4,'receive',$5)`, [tenantId, branchId, p.id, input.initialStock, userId]);
    }
    await audit(client, tenantId, userId, 'product.create', { id: p.id, name: p.name, priceCentavos: p.price_centavos, initialStock: input.initialStock ?? 0 });
    await client.query('COMMIT');
    return p;
  } catch (e) { await client.query('ROLLBACK'); return mapDbError(e); } finally { client.release(); }
}

const FIELD: Record<string, string> = {
  name: 'name', priceCentavos: 'price_centavos', vatType: 'vat_type', barcode: 'barcode',
  sku: 'sku', unit: 'unit', isWeighed: 'is_weighed', active: 'active', reorderLevel: 'reorder_level',
};
export async function updateProduct(pool: Pool, tenantId: string, userId: string, id: string, input: EditProduct) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query(`SELECT ${COLS} FROM products WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [id, tenantId])).rows[0];
    if (!cur) throw new SaleError('Unknown product');
    const sets: string[] = [], vals: unknown[] = [], changes: Record<string, unknown> = {};
    for (const [k, col] of Object.entries(FIELD)) {
      let v = (input as any)[k];
      if (v === undefined) continue;
      if (k === 'reorderLevel' && v !== null) v = round3(v);
      const before = col === 'price_centavos' ? Number(cur[col]) : col === 'reorder_level' ? lvl(cur[col]) : cur[col];
      if (v === before) continue;
      vals.push(v); sets.push(`${col} = $${vals.length}`); changes[k] = { from: before, to: v };
    }
    if (!sets.length) { await client.query('ROLLBACK'); return shape(cur); }
    vals.push(id, tenantId);
    const r = await client.query(`UPDATE products SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND tenant_id = $${vals.length} RETURNING ${COLS}`, vals);
    await audit(client, tenantId, userId, 'product.update', { id, changes });
    await client.query('COMMIT');
    return shape(r.rows[0]);
  } catch (e) { await client.query('ROLLBACK'); return mapDbError(e); } finally { client.release(); }
}

async function moveStock(pool: Pool, tenantId: string, userId: string, productId: string, qty: number, reason: 'receive' | 'adjust', note?: string) {
  const branchId = await branchOf(pool, tenantId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const p = await client.query(`SELECT 1 FROM products WHERE id = $1 AND tenant_id = $2`, [productId, tenantId]);
    if (!p.rowCount) throw new SaleError('Unknown product');
    await client.query(
      `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenantId, branchId, productId, qty, reason, userId]);
    await audit(client, tenantId, userId, `stock.${reason}`, { productId, qty, note: note ?? null });
    const s = await client.query(
      `SELECT COALESCE(SUM(qty_change),0) s FROM stock_movements WHERE product_id = $1 AND branch_id = $2`, [productId, branchId]);
    await client.query('COMMIT');
    return { productId, stock: Number(s.rows[0].s) };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}
export const receiveStock = (pool: Pool, t: string, u: string, i: z.infer<typeof ReceiveStock>) =>
  moveStock(pool, t, u, i.productId, i.qty, 'receive', i.note);
export const adjustStock = (pool: Pool, t: string, u: string, i: z.infer<typeof AdjustStock>) =>
  moveStock(pool, t, u, i.productId, i.qty, 'adjust', i.reason);

export async function inventory(pool: Pool, tenantId: string) {
  const branchId = await branchOf(pool, tenantId);
  const tax = await loadTenantTax(pool, tenantId);
  const r = await pool.query(
    `SELECT p.id, p.name, p.barcode, p.sku, p.price_centavos, p.vat_type, p.unit, p.is_weighed, p.active, p.reorder_level,
            COALESCE(SUM(m.qty_change), 0) AS stock
     FROM products p LEFT JOIN stock_movements m ON m.product_id = p.id AND m.branch_id = $2
     WHERE p.tenant_id = $1 GROUP BY p.id ORDER BY p.name`, [tenantId, branchId]);
  return { vat: tax.taxable, products: r.rows.map((x) => {
    const stock = Number(x.stock), p = shape(x);
    return { ...p, stock, status: stockStatus(p.active, stock, p.reorder_level) };
  }) };
}

// Products that need re-ordering: out of stock first, then the lowest relative to their reorder level.
export async function lowStock(pool: Pool, tenantId: string) {
  const all = (await inventory(pool, tenantId)).products.filter((p) => p.status !== 'ok');
  const ratio = (p: { stock: number; reorder_level: number | null }) => (p.reorder_level ? p.stock / p.reorder_level : 0);
  all.sort((a, b) => (a.status === b.status ? ratio(a) - ratio(b) || a.name.localeCompare(b.name) : a.status === 'out' ? -1 : 1));
  return { count: all.length, outCount: all.filter((p) => p.status === 'out').length,
    items: all.slice(0, 100).map((p) => ({ id: p.id, name: p.name, unit: p.unit, stock: p.stock, reorderLevel: p.reorder_level, status: p.status })) };
}

// ---------- routes (managers and owners only; the page itself is public but its data is not) ----------
export function registerProducts(app: FastifyInstance, pool: Pool) {
  PUBLIC.add('GET /manage');
  for (const k of ['GET /inventory', 'GET /inventory/low', 'POST /products', 'PATCH /products/:id', 'POST /stock/receive', 'POST /stock/adjust']) MANAGER_UP.add(k);

  app.get('/manage', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/manage.html', import.meta.url), 'utf8')));
  app.get('/inventory', async (req) => inventory(pool, req.session!.tenantId));
  app.get('/inventory/low', async (req) => lowStock(pool, req.session!.tenantId));
  app.post('/products', async (req) => createProduct(pool, req.session!.tenantId, req.session!.userId, NewProduct.parse(req.body)));
  app.patch('/products/:id', async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return updateProduct(pool, req.session!.tenantId, req.session!.userId, id, EditProduct.parse(req.body));
  });
  app.post('/stock/receive', async (req) => receiveStock(pool, req.session!.tenantId, req.session!.userId, ReceiveStock.parse(req.body)));
  app.post('/stock/adjust', async (req) => adjustStock(pool, req.session!.tenantId, req.session!.userId, AdjustStock.parse(req.body)));
}
