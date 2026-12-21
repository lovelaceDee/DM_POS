// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale, SaleError } from './sales';
import { createProduct, updateProduct, receiveStock, adjustStock, inventory, NewProduct, AdjustStock } from './products';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let A: { tenantId: string; terminalId: string; userId: string };
let B: { tenantId: string };
const np = (o: Record<string, unknown>) => NewProduct.parse({ name: 'Item', priceCentavos: 5000, ...o });

async function mkStore(name: string) {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ($1,'1','x',true) RETURNING id`, [name]);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
  const userId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  return { tenantId, terminalId, userId };
}
beforeAll(async () => { A = await mkStore('PA'); B = await mkStore('PB'); });
afterAll(() => pool.end());

describe('products', () => {
  it('creates a product with starting stock and shows it in inventory', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Milk', barcode: '111', initialStock: 12 }));
    expect(p.price_centavos).toBe(5000);
    const inv = await inventory(pool, A.tenantId);
    expect(inv.vat).toBe(true);
    expect(inv.products.find((x) => x.id === p.id)?.stock).toBe(12);
  });

  it('turns blank barcode/SKU into null so many products can leave them empty', async () => {
    const a = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Plain 1', barcode: '', sku: '' }));
    const b = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Plain 2', barcode: '  ' }));
    expect(a.barcode).toBeNull(); expect(b.barcode).toBeNull();
  });

  it('rejects a duplicate barcode in the same store but allows it in another', async () => {
    await createProduct(pool, A.tenantId, A.userId, np({ name: 'X1', barcode: '999' }));
    await expect(createProduct(pool, A.tenantId, A.userId, np({ name: 'X2', barcode: '999' }))).rejects.toBeInstanceOf(SaleError);
    await expect(createProduct(pool, B.tenantId, A.userId, np({ name: 'X3', barcode: '999' }))).resolves.toBeTruthy();
  });

  it('rejects bad input (negative or fractional price)', () => {
    expect(() => np({ priceCentavos: -1 })).toThrow();
    expect(() => np({ priceCentavos: 10.5 })).toThrow();
    expect(() => np({ name: '  ' })).toThrow();
  });

  it('a price change is audited and does not rewrite past sales', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Soda', priceCentavos: 8500, initialStock: 5 }));
    const sale = await createSale(pool, { tenantId: A.tenantId, terminalId: A.terminalId, cashierId: A.userId,
      items: [{ productId: p.id, qty: 1 }], payments: [{ method: 'cash', amountCentavos: 8500 }] });
    await updateProduct(pool, A.tenantId, A.userId, p.id, { priceCentavos: 9500 });
    const old = (await pool.query(`SELECT unit_price_centavos u, name_snapshot n FROM sale_items WHERE sale_id=$1`, [sale.saleId])).rows[0];
    expect(Number(old.u)).toBe(8500);
    const next = await createSale(pool, { tenantId: A.tenantId, terminalId: A.terminalId, cashierId: A.userId,
      items: [{ productId: p.id, qty: 1 }], payments: [{ method: 'cash', amountCentavos: 9500 }] });
    expect(next.totals.total).toBe(9500);
    const log = (await pool.query(`SELECT detail FROM audit_log WHERE action='product.update' AND detail->>'id'=$1`, [p.id])).rows[0].detail;
    expect(log.changes.priceCentavos).toEqual({ from: 8500, to: 9500 });
  });

  it('cannot edit another store\'s product', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Mine' }));
    await expect(updateProduct(pool, B.tenantId, A.userId, p.id, { priceCentavos: 1 })).rejects.toBeInstanceOf(SaleError);
  });

  it('a deactivated product can no longer be sold', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Old item' }));
    await updateProduct(pool, A.tenantId, A.userId, p.id, { active: false });
    await expect(createSale(pool, { tenantId: A.tenantId, terminalId: A.terminalId, cashierId: A.userId,
      items: [{ productId: p.id, qty: 1 }], payments: [{ method: 'cash', amountCentavos: 5000 }] })).rejects.toBeInstanceOf(SaleError);
  });
});

describe('stock', () => {
  it('receive adds, adjust can remove, both are audited', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Eggs', initialStock: 10 }));
    expect((await receiveStock(pool, A.tenantId, A.userId, { productId: p.id, qty: 5 })).stock).toBe(15);
    expect((await adjustStock(pool, A.tenantId, A.userId, { productId: p.id, qty: -3, reason: 'broken' })).stock).toBe(12);
    const n = (await pool.query(`SELECT count(*)::int n FROM audit_log WHERE action IN ('stock.receive','stock.adjust') AND detail->>'productId'=$1`, [p.id])).rows[0].n;
    expect(n).toBe(2);
  });
  it('adjustments need a reason and a non-zero amount', () => {
    const base = { productId: '00000000-0000-0000-0000-000000000000' };
    expect(() => AdjustStock.parse({ ...base, qty: -1, reason: '' })).toThrow();
    expect(() => AdjustStock.parse({ ...base, qty: 0, reason: 'zero' })).toThrow();
  });
  it('cannot move stock for another store\'s product', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Theirs' }));
    await expect(receiveStock(pool, B.tenantId, A.userId, { productId: p.id, qty: 1 })).rejects.toBeInstanceOf(SaleError);
  });
});
