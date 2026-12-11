// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale, SaleError } from './sales';
import { voidSale } from './voids';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let c: { tenantId: string; terminalId: string; cashierId: string; managerId: string; bread: string };

const stock = async (p: string) =>
  Number((await pool.query(`SELECT COALESCE(SUM(qty_change),0) s FROM stock_movements WHERE product_id=$1`, [p])).rows[0].s);

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('V','1','x',true) RETURNING id`, []);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  const managerId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
  c = { tenantId, terminalId, cashierId, managerId, bread };
});
afterAll(() => pool.end());

const sell = () => createSale(pool, { tenantId: c.tenantId, terminalId: c.terminalId, cashierId: c.cashierId,
  items: [{ productId: c.bread, qty: 3 }], payments: [{ method: 'cash', amountCentavos: 33600 }] });

describe('voidSale', () => {
  it('voids a sale, restores stock, and keeps the original sale row', async () => {
    const before = await stock(c.bread);
    const s = await sell();
    expect(await stock(c.bread)).toBe(before - 3);
    const r = await voidSale(pool, { tenantId: c.tenantId, saleId: s.saleId, approvedBy: c.managerId, reason: 'Customer changed mind' });
    expect(r.status).toBe('voided');
    expect(await stock(c.bread)).toBe(before);
    const row = (await pool.query(`SELECT status, total_centavos FROM sales WHERE id=$1`, [s.saleId])).rows[0];
    expect(row.status).toBe('voided');
    expect(Number(row.total_centavos)).toBe(33600);
    expect((await pool.query(`SELECT 1 FROM voids WHERE sale_id=$1`, [s.saleId])).rowCount).toBe(1);
  });

  it('rejects a cashier as approver and changes nothing', async () => {
    const s = await sell();
    const before = await stock(c.bread);
    await expect(voidSale(pool, { tenantId: c.tenantId, saleId: s.saleId, approvedBy: c.cashierId, reason: 'test' }))
      .rejects.toBeInstanceOf(SaleError);
    expect(await stock(c.bread)).toBe(before);
    expect((await pool.query(`SELECT status FROM sales WHERE id=$1`, [s.saleId])).rows[0].status).toBe('completed');
  });

  it('cannot void the same sale twice, even simultaneously', async () => {
    const s = await sell();
    const before = await stock(c.bread);
    const go = () => voidSale(pool, { tenantId: c.tenantId, saleId: s.saleId, approvedBy: c.managerId, reason: 'duplicate' });
    const results = await Promise.allSettled([go(), go(), go()]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(await stock(c.bread)).toBe(before + 3);
  });

  it('refuses a sale from another tenant', async () => {
    const s = await sell();
    await expect(voidSale(pool, { tenantId: '00000000-0000-0000-0000-000000000000', saleId: s.saleId, approvedBy: c.managerId, reason: 'x yz' }))
      .rejects.toBeInstanceOf(SaleError);
  });
});
