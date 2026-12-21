// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale, SaleError } from './sales';
import { voidSale } from './voids';
import { refundSale } from './refunds';
import { resolveRange, rangeReport, addDays } from './rangereport';

describe('resolveRange (weeks run Monday to Sunday)', () => {
  const wed = '2026-12-23'; // a Wednesday
  it('presets on a normal Wednesday', () => {
    expect(resolveRange({ preset: 'today' }, wed)).toEqual({ from: wed, to: wed });
    expect(resolveRange({ preset: 'yesterday' }, wed)).toEqual({ from: '2026-12-22', to: '2026-12-22' });
    expect(resolveRange({ preset: 'this_week' }, wed)).toEqual({ from: '2026-12-21', to: wed });
    expect(resolveRange({ preset: 'last_week' }, wed)).toEqual({ from: '2026-12-14', to: '2026-12-20' });
    expect(resolveRange({ preset: 'last_7_days' }, wed)).toEqual({ from: '2026-12-17', to: wed });
    expect(resolveRange({ preset: 'this_month' }, wed)).toEqual({ from: '2026-12-01', to: wed });
    expect(resolveRange({ preset: 'last_month' }, wed)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolveRange({ preset: 'last_30_days' }, wed)).toEqual({ from: '2026-11-24', to: wed });
    expect(resolveRange({ preset: 'this_year' }, wed)).toEqual({ from: '2026-01-01', to: wed });
  });
  it('a Sunday still belongs to the week that started on Monday', () => {
    expect(resolveRange({ preset: 'this_week' }, '2026-12-27')).toEqual({ from: '2026-12-21', to: '2026-12-27' });
    expect(resolveRange({ preset: 'last_week' }, '2026-12-27')).toEqual({ from: '2026-12-14', to: '2026-12-20' });
  });
  it('a Monday: this week is just today', () => {
    expect(resolveRange({ preset: 'this_week' }, '2026-12-21')).toEqual({ from: '2026-12-21', to: '2026-12-21' });
  });
  it('handles the year boundary and a leap-year February', () => {
    expect(resolveRange({ preset: 'last_month' }, '2027-01-02')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(resolveRange({ preset: 'this_week' }, '2027-01-02')).toEqual({ from: '2026-12-28', to: '2027-01-02' });
    expect(resolveRange({ preset: 'last_month' }, '2028-03-05')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });
  it('custom dates, and defaults to today with nothing given', () => {
    expect(resolveRange({ from: '2026-12-01', to: '2026-12-15' }, wed)).toEqual({ from: '2026-12-01', to: '2026-12-15' });
    expect(resolveRange({}, wed)).toEqual({ from: wed, to: wed });
  });
  it('rejects bad input with clear errors', () => {
    expect(() => resolveRange({ preset: 'nope' }, wed)).toThrow(SaleError);
    expect(() => resolveRange({ from: '2026-12-10' }, wed)).toThrow(/both/);
    expect(() => resolveRange({ from: '2026-12-10', to: '2026-12-01' }, wed)).toThrow(/on or before/);
    expect(() => resolveRange({ from: '2026-13-01', to: '2026-13-02' }, wed)).toThrow(/Dates must/);
    expect(() => resolveRange({ from: '2026-02-30', to: '2026-03-01' }, wed)).toThrow(/Dates must/);
    expect(() => resolveRange({ from: '2025-01-01', to: '2026-12-31' }, wed)).toThrow(/366/);
    expect(resolveRange({ from: '2026-01-01', to: '2026-12-31' }, wed).to).toBe('2026-12-31');
  });
  it('addDays crosses month ends', () => { expect(addDays('2026-12-31', 1)).toBe('2027-01-01'); });
});

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let c: { tenantId: string; terminalId: string; cashierId: string; managerId: string; bread: string; rice: string };
afterAll(() => pool.end());

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('RR','1','x',true) RETURNING id`, []);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  const managerId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
  const rice = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Rice',5600,'vat_exempt') RETURNING id`, [tenantId]);
  c = { tenantId, terminalId, cashierId, managerId, bread, rice };
});

async function sellAt(when: string, items: { productId: string; qty: number }[], total: number) {
  const s = await createSale(pool, { tenantId: c.tenantId, terminalId: c.terminalId, cashierId: c.cashierId, items,
    payments: [{ method: 'cash', amountCentavos: total }] });
  await pool.query(`UPDATE sales SET created_at = $1::timestamptz WHERE id = $2`, [when, s.saleId]); // move it to a past time
  return s;
}

describe('rangeReport', () => {
  it('splits days at midnight Manila time and totals correctly', async () => {
    await sellAt('2026-01-05 10:00+08', [{ productId: c.bread, qty: 1 }], 11200);          // Jan 5
    await sellAt('2026-01-06 23:30+08', [{ productId: c.rice, qty: 2 }], 11200);           // Jan 6, late night
    await sellAt('2026-01-07 00:10+08', [{ productId: c.bread, qty: 1 }], 11200);          // Jan 7, just after midnight
    const v = await sellAt('2026-01-06 12:00+08', [{ productId: c.bread, qty: 3 }], 33600);
    await voidSale(pool, { tenantId: c.tenantId, saleId: v.saleId, approvedBy: c.managerId, reason: 'test void' });

    const one = await rangeReport(pool, c.tenantId, '2026-01-06', '2026-01-06');
    expect(one.salesCount).toBe(1);
    expect(one.netSales).toBe(11200);
    expect(one.voided).toEqual({ count: 1, total: 33600 });

    const all = await rangeReport(pool, c.tenantId, '2026-01-05', '2026-01-07');
    expect(all.days).toBe(3);
    expect(all.salesCount).toBe(3);
    expect(all.netSales).toBe(33600);
    expect(all.vatableSales).toBe(20000);
    expect(all.vatAmount).toBe(2400);
    expect(all.vatExemptSales).toBe(11200);
    expect(all.grossSales - all.discountTotal).toBe(all.netSales);
    expect(Object.values(all.payments).reduce((a, b) => a + b, 0)).toBe(all.netSales);
    expect(all.byDay.map((d) => [d.date, d.salesCount, d.netSales])).toEqual([
      ['2026-01-05', 1, 11200], ['2026-01-06', 1, 11200], ['2026-01-07', 1, 11200]]);
    expect(all.byDay[1].voided).toBe(1);
  });

  it('lists top products and excludes voided sales from them', async () => {
    const r = await rangeReport(pool, c.tenantId, '2026-01-05', '2026-01-07');
    expect(r.topProducts[0]).toEqual({ name: 'Bread', qty: 2, revenue: 22400 });
    expect(r.topProducts[1]).toEqual({ name: 'Rice', qty: 2, revenue: 11200 });
  });

  it('includes zero-sales days so a chart has no gaps', async () => {
    const r = await rangeReport(pool, c.tenantId, '2026-01-01', '2026-01-04');
    expect(r.byDay).toHaveLength(4);
    expect(r.byDay.every((d) => d.salesCount === 0 && d.netSales === 0)).toBe(true);
    expect(r.salesCount).toBe(0);
  });

  it('never mixes in another store', async () => {
    const other = (await pool.query(`INSERT INTO tenants (registered_name,tin,address) VALUES ('RR2','1','x') RETURNING id`)).rows[0].id;
    const r = await rangeReport(pool, other, '2026-01-01', '2026-12-31');
    expect(r.salesCount).toBe(0);
  });
});

describe('refunds in the report', () => {
  it('are counted on the day given, taken off net sales, and listed by method', async () => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
    const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
    const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('RF','1','x',true) RETURNING id`, []);
    const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
    const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
    const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
    const mgr = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
    const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
    const s = await createSale(pool, { tenantId, terminalId, cashierId, items: [{ productId: bread, qty: 2 }], payments: [{ method: 'cash', amountCentavos: 22400 }] });
    const item = (await pool.query(`SELECT id FROM sale_items WHERE sale_id = $1`, [s.saleId])).rows[0].id;
    await refundSale(pool, { tenantId, saleId: s.saleId, approvedBy: mgr, reason: 'customer returned one', method: 'gcash', items: [{ saleItemId: item, qty: 1, restock: true }] });

    const r = await rangeReport(pool, tenantId, today, today);
    expect(r.netSales).toBe(22400);
    expect(r.refunds).toMatchObject({ count: 1, total: 11200, vatAmount: 1200, vatableSales: 10000, byMethod: { gcash: 11200 } });
    expect(r.netAfterRefunds).toBe(11200);
    expect(r.byDay[0].refunds).toBe(11200);
    const none = await rangeReport(pool, tenantId, '2026-01-01', '2026-01-02');
    expect(none.refunds.count).toBe(0);
    expect(none.netAfterRefunds).toBe(0);
  });
});
