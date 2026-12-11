// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale } from './sales';
import { voidSale } from './voids';
import { dailyReport } from './reports';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let tenantId: string;

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('R','1','x',true) RETURNING id`, []);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'Counter 1') RETURNING id`, [tenantId, b]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  const managerId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
  const base = { tenantId, terminalId, cashierId };
  await createSale(pool, { ...base, items: [{ productId: bread, qty: 1 }], payments: [{ method: 'cash', amountCentavos: 11200 }] });
  await createSale(pool, { ...base, items: [{ productId: bread, qty: 1 }],
    seniorPwd: { kind: 'senior', customerName: 'J', idNo: '1' }, payments: [{ method: 'gcash', amountCentavos: 8000 }] });
  const v = await createSale(pool, { ...base, items: [{ productId: bread, qty: 2 }], payments: [{ method: 'cash', amountCentavos: 22400 }] });
  await voidSale(pool, { tenantId, saleId: v.saleId, approvedBy: managerId, reason: 'test void' });
});
afterAll(() => pool.end());

describe('dailyReport', () => {
  it('totals completed sales, excludes voids, and balances', async () => {
    const r = await dailyReport(pool, tenantId);
    expect(r.salesCount).toBe(2);
    expect(r.vatableSales).toBe(10000);
    expect(r.vatAmount).toBe(1200);
    expect(r.vatExemptSales).toBe(10000);
    expect(r.discounts).toEqual({ senior: 2000 });
    expect(r.netSales).toBe(19200);
    expect(r.grossSales - r.discountTotal).toBe(r.netSales);
    expect(r.payments).toEqual({ cash: 11200, gcash: 8000 });
    expect(Object.values(r.payments).reduce((a, b) => a + b, 0)).toBe(r.netSales);
    expect(r.voided).toEqual({ count: 1, total: 22400 });
    expect(r.terminals).toEqual([{ name: 'Counter 1', firstInvoice: 1, lastInvoice: 3, issued: 3 }]);
  });

  it('returns zeros for a day with no sales', async () => {
    const r = await dailyReport(pool, tenantId, '2020-01-01');
    expect(r.salesCount).toBe(0);
    expect(r.netSales).toBe(0);
    expect(r.terminals).toEqual([]);
  });
});
