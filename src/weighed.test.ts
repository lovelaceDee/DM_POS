// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale, checkQty, SaleError } from './sales';
import { lineGross } from './tax';
import { voidSale } from './voids';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let c: { tenantId: string; terminalId: string; cashierId: string; managerId: string; pork: string; bread: string };
afterAll(() => pool.end());

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('W','1','x',true) RETURNING id`, []);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  const managerId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  const pork = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type,unit,is_weighed) VALUES ($1,'Pork',38000,'vat_exempt','kg',true) RETURNING id`, [tenantId]);
  const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
  await pool.query(`INSERT INTO stock_movements (tenant_id,branch_id,product_id,qty_change,reason) VALUES ($1,$2,$3,50,'receive')`, [tenantId, b, pork]);
  c = { tenantId, terminalId, cashierId, managerId, pork, bread };
});

const stock = async (id: string) => Number((await pool.query(`SELECT COALESCE(SUM(qty_change),0) s FROM stock_movements WHERE product_id = $1`, [id])).rows[0].s);
const sell = (items: { productId: string; qty: number }[], pay = 100000) =>
  createSale(pool, { tenantId: c.tenantId, terminalId: c.terminalId, cashierId: c.cashierId, items, payments: [{ method: 'cash', amountCentavos: pay }] });

describe('quantity rules', () => {
  it('checkQty: pieces must be whole, weights may have 3 decimals', () => {
    expect(() => checkQty('Bread', 2, false, 'pc')).not.toThrow();
    expect(() => checkQty('Bread', 0.5, false, 'pc')).toThrow(/whole number/);
    expect(() => checkQty('Pork', 0.35, true, 'kg')).not.toThrow();
    expect(() => checkQty('Pork', 0.001, true, 'kg')).not.toThrow();
    expect(() => checkQty('Pork', 0.0004, true, 'kg')).toThrow(/3 decimals/);
    expect(() => checkQty('Pork', 0.3504, true, 'kg')).toThrow(/3 decimals/);
    expect(() => checkQty('Pork', 0, true, 'kg')).toThrow(/more than zero/);
    expect(() => checkQty('Pork', -1, true, 'kg')).toThrow(/more than zero/);
    expect(() => checkQty('Pork', 100000, true, 'kg')).toThrow(/too large/);
    expect(() => checkQty('Pork', NaN, true, 'kg')).toThrow(SaleError);
  });

  it('line totals use exact integer math and round half-up to the centavo', () => {
    const line = (qty: number, price: number) => lineGross({ name: 'x', qty, unitPriceCentavos: price, vatType: 'vatable' });
    expect(line(0.35, 38000)).toBe(13300);
    expect(line(1.5, 101)).toBe(152);       // 151.5 -> 152
    expect(line(0.005, 100)).toBe(1);       // 0.5 -> 1
    expect(line(0.004, 100)).toBe(0);       // 0.4 -> 0
    expect(line(2, 5600)).toBe(11200);
    expect(line(99999.999, 1_000_000)).toBe(99_999_999_000); // far beyond float-safe rounding trouble
    expect(() => line(0.3504, 100)).toThrow(/3 decimals/);
  });
});

describe('selling by weight', () => {
  it('sells 0.350 kg, charges exactly, stores the weight and deducts stock in kg', async () => {
    const s = await sell([{ productId: c.pork, qty: 0.35 }]);
    expect(s.totals.total).toBe(13300);
    expect(await stock(c.pork)).toBeCloseTo(49.65, 3);
    const row = (await pool.query(`SELECT qty, line_total_centavos FROM sale_items WHERE sale_id = $1`, [s.saleId])).rows[0];
    expect(Number(row.qty)).toBe(0.35);
    expect(Number(row.line_total_centavos)).toBe(13300);
  });

  it('rejects a weight with too many decimals and a fractional piece item, and changes nothing', async () => {
    const before = await stock(c.pork);
    await expect(sell([{ productId: c.pork, qty: 0.3504 }])).rejects.toThrow(/3 decimals/);
    await expect(sell([{ productId: c.bread, qty: 0.5 }])).rejects.toThrow(/whole number/);
    expect(await stock(c.pork)).toBe(before);
  });

  it('mixes weighed and piece items in one sale', async () => {
    const s = await sell([{ productId: c.pork, qty: 1.234 }, { productId: c.bread, qty: 2 }]);
    expect(s.totals.total).toBe(Math.round(1.234 * 38000) + 2 * 11200);
  });

  it('a void puts the exact weight back', async () => {
    const before = await stock(c.pork);
    const s = await sell([{ productId: c.pork, qty: 0.75 }]);
    expect(await stock(c.pork)).toBeCloseTo(before - 0.75, 3);
    await voidSale(pool, { tenantId: c.tenantId, saleId: s.saleId, approvedBy: c.managerId, reason: 'test' });
    expect(await stock(c.pork)).toBeCloseTo(before, 3);
  });
});
