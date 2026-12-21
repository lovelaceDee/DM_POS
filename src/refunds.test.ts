// Integration test: needs Postgres with db/schema.sql (incl. db/migrations/002_refunds.sql) loaded.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale, SaleError } from './sales';
import { voidSale } from './voids';
import { refundSale, lookupSales } from './refunds';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let c: { t: string; b: string; term: string; cashier: string; mgr: string; owner: string; bread: string; odd: string; pork: string; rice: string; t2: string; mgr2: string };
afterAll(() => pool.end());

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const t = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('Refunds Inc','1','x',true) RETURNING id`, []);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [t]);
  const term = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [t, b]);
  const user = (name: string, role: string, tenant = t) => q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,$2,$3,'x') RETURNING id`, [tenant, name, role]);
  const prod = (name: string, price: number, vat: string, unit = 'pc', weighed = false) =>
    q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type,unit,is_weighed) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [t, name, price, vat, unit, weighed]);
  const t2 = await q(`INSERT INTO tenants (registered_name,tin,address) VALUES ('Other Store','1','x') RETURNING id`, []);
  c = { t, b, term, cashier: await user('C', 'cashier'), mgr: await user('M', 'manager'), owner: await user('O', 'owner'),
    bread: await prod('Bread', 11200, 'vatable'), odd: await prod('Odd', 101, 'vatable'), pork: await prod('Pork', 38000, 'vat_exempt', 'kg', true),
    rice: await prod('Rice', 5600, 'vat_exempt'), t2, mgr2: await user('M2', 'manager', t2) };
});

const stock = async (id: string) => Number((await pool.query(`SELECT COALESCE(SUM(qty_change),0) s FROM stock_movements WHERE product_id = $1`, [id])).rows[0].s);
const sell = (items: { productId: string; qty: number }[], senior = false, pay = 1_000_000) =>
  createSale(pool, { tenantId: c.t, terminalId: c.term, cashierId: c.cashier, items, payments: [{ method: 'cash', amountCentavos: pay }],
    ...(senior ? { seniorPwd: { kind: 'senior' as const, customerName: 'Lola', idNo: '123' } } : {}) });
const lines = async (saleId: string) => (await pool.query(`SELECT id, name_snapshot AS name FROM sale_items WHERE sale_id = $1 ORDER BY name_snapshot`, [saleId])).rows;
const refund = (saleId: string, items: { saleItemId: string; qty: number; restock?: boolean }[], over: object = {}, dry = false) =>
  refundSale(pool, { tenantId: c.t, saleId, approvedBy: c.mgr, reason: 'customer returned it', method: 'cash',
    items: items.map((i) => ({ restock: true, ...i })), ...over } as any, { dryRun: dry });

describe('refunding', () => {
  it('a full refund of one line takes back its VAT, puts the goods back and numbers the refund', async () => {
    const s = await sell([{ productId: c.bread, qty: 1 }]);
    const [l] = await lines(s.saleId);
    const before = await stock(c.bread);
    const r = await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }]);
    expect(r).toMatchObject({ total: 11200, vatable: 10000, vat: 1200, exempt: 0, discount: 0 });
    expect(r.refundNo).toBe(1);
    expect(await stock(c.bread)).toBe(before + 1);
    expect((await pool.query(`SELECT status FROM sales WHERE id = $1`, [s.saleId])).rows[0].status).toBe('completed'); // the sale itself is untouched
    const s2 = await sell([{ productId: c.bread, qty: 1 }]);
    expect((await refund(s2.saleId, [{ saleItemId: (await lines(s2.saleId))[0].id, qty: 1 }])).refundNo).toBe(2);
  });

  it('refunding in pieces never drifts by a centavo: VAT and total add up to exactly what the sale recorded', async () => {
    const s = await sell([{ productId: c.odd, qty: 3 }]); // 3 x 1.01 = 3.03: per-piece rounding would give 33 centavos VAT, the sale has 32
    const [l] = await lines(s.saleId);
    expect(s.totals.vatAmount).toBe(32);
    const parts = [];
    for (let i = 0; i < 3; i++) parts.push(await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }]));
    const sum = (k: 'total' | 'vat' | 'vatable') => parts.reduce((a, p) => a + p[k], 0);
    expect(sum('total')).toBe(303);
    expect(sum('vat')).toBe(s.totals.vatAmount);
    expect(sum('vatable')).toBe(s.totals.vatableSales);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 1 }])).rejects.toThrow(/already been fully returned/);
  });

  it('cannot return more than was sold, even across several refunds', async () => {
    const s = await sell([{ productId: c.bread, qty: 3 }]);
    const [l] = await lines(s.saleId);
    await refund(s.saleId, [{ saleItemId: l.id, qty: 2 }]);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 2 }])).rejects.toThrow(/Only 1 pc/);
    expect((await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }])).total).toBe(11200);
  });

  it('a Senior/PWD sale refunds what the customer actually paid, and the whole sale adds back to its total', async () => {
    const s = await sell([{ productId: c.bread, qty: 2 }, { productId: c.rice, qty: 1 }], true);
    const ls = await lines(s.saleId);
    const bread = ls.find((x: any) => x.name === 'Bread'), rice = ls.find((x: any) => x.name === 'Rice');
    const r1 = await refund(s.saleId, [{ saleItemId: bread.id, qty: 1 }]);
    expect(r1.total).toBeLessThan(11200);              // not the shelf price: VAT removed and 20% off
    expect(r1.discount).toBeGreaterThan(0);
    const r2 = await refund(s.saleId, [{ saleItemId: bread.id, qty: 1 }, { saleItemId: rice.id, qty: 1 }]);
    expect(r1.total + r2.total).toBe(s.totals.total);
    expect(r1.discount + r2.discount).toBe(s.totals.discountTotal);
  });

  it('weighed items: partial weights work, and the exact remainder closes the line', async () => {
    const s = await sell([{ productId: c.pork, qty: 1.5 }]);
    const [l] = await lines(s.saleId);
    const a = await refund(s.saleId, [{ saleItemId: l.id, qty: 0.35 }]);
    expect(a.total).toBe(13300);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 0.3504 }])).rejects.toThrow(/3 decimals/);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 1.2 }])).rejects.toThrow(/Only 1.15 kg/);
    const b = await refund(s.saleId, [{ saleItemId: l.id, qty: 1.15 }]);
    expect(a.total + b.total).toBe(57000);
  });

  it('goods that are not restocked leave stock alone', async () => {
    const s = await sell([{ productId: c.rice, qty: 2 }]);
    const [l] = await lines(s.saleId);
    const before = await stock(c.rice);
    await refund(s.saleId, [{ saleItemId: l.id, qty: 1, restock: false }]);
    expect(await stock(c.rice)).toBe(before);
    await refund(s.saleId, [{ saleItemId: l.id, qty: 1, restock: true }]);
    expect(await stock(c.rice)).toBe(before + 1);
  });
});

describe('rules and safety', () => {
  it('only a manager or owner can approve; a reason is required; unknown items are refused', async () => {
    const s = await sell([{ productId: c.bread, qty: 1 }]);
    const [l] = await lines(s.saleId);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 1 }], { approvedBy: c.cashier })).rejects.toThrow(/manager or owner/);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 1 }], { reason: 'x' })).rejects.toThrow();
    await expect(refund(s.saleId, [{ saleItemId: '00000000-0000-4000-8000-000000000000', qty: 1 }])).rejects.toThrow(/not part of this sale/);
    await expect(refund(s.saleId, [{ saleItemId: l.id, qty: 1 }, { saleItemId: l.id, qty: 1 }])).rejects.toThrow(/only once/);
    expect((await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }], { approvedBy: c.owner })).total).toBe(11200);
  });

  it('voided sales cannot be refunded, and refunded sales cannot be voided', async () => {
    const v = await sell([{ productId: c.bread, qty: 1 }]);
    await voidSale(pool, { tenantId: c.t, saleId: v.saleId, approvedBy: c.mgr, reason: 'oops' });
    await expect(refund(v.saleId, [{ saleItemId: (await lines(v.saleId))[0].id, qty: 1 }])).rejects.toThrow(/voided/);
    const r = await sell([{ productId: c.bread, qty: 2 }]);
    await refund(r.saleId, [{ saleItemId: (await lines(r.saleId))[0].id, qty: 1 }]);
    await expect(voidSale(pool, { tenantId: c.t, saleId: r.saleId, approvedBy: c.mgr, reason: 'too late' })).rejects.toThrow(/already has refunds/);
  });

  it('a preview shows the exact amount and writes nothing', async () => {
    const s = await sell([{ productId: c.bread, qty: 2 }]);
    const [l] = await lines(s.saleId);
    const counter = async () => Number((await pool.query(`SELECT last_refund_no n FROM terminals WHERE id = $1`, [c.term])).rows[0].n);
    const n0 = await counter(), st0 = await stock(c.bread);
    const p = await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }], {}, true);
    expect(p.total).toBe(11200);
    expect(await counter()).toBe(n0);
    expect(await stock(c.bread)).toBe(st0);
    expect((await pool.query(`SELECT count(*)::int n FROM refunds WHERE sale_id = $1`, [s.saleId])).rows[0].n).toBe(0);
    const real = await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }]);
    expect(real.total).toBe(p.total);
  });

  it('two refunds at the same moment cannot both take the same goods', async () => {
    const s = await sell([{ productId: c.bread, qty: 1 }]);
    const [l] = await lines(s.saleId);
    const res = await Promise.allSettled([refund(s.saleId, [{ saleItemId: l.id, qty: 1 }]), refund(s.saleId, [{ saleItemId: l.id, qty: 1 }])]);
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(res.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('refund records are append-only', async () => {
    await expect(pool.query(`UPDATE refunds SET total_centavos = 0`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM refund_items`)).rejects.toThrow(/append-only/);
  });

  it('another store cannot refund or even see this store\'s sales', async () => {
    const s = await sell([{ productId: c.bread, qty: 1 }]);
    const [l] = await lines(s.saleId);
    await expect(refundSale(pool, { tenantId: c.t2, saleId: s.saleId, approvedBy: c.mgr2, reason: 'sneaky', method: 'cash',
      items: [{ saleItemId: l.id, qty: 1, restock: true }] })).rejects.toThrow(/Unknown sale/);
    expect(await lookupSales(pool, c.t2, s.invoiceNo)).toEqual([]);
  });
});

describe('looking up sales', () => {
  it('shows what was sold, what is already back and what can still be returned', async () => {
    const s = await sell([{ productId: c.bread, qty: 3 }]);
    const [l] = await lines(s.saleId);
    await refund(s.saleId, [{ saleItemId: l.id, qty: 1 }]);
    const found = (await lookupSales(pool, c.t, s.invoiceNo)).find((x) => x.saleId === s.saleId)!;
    expect(found.status).toBe('completed');
    expect(found.items[0]).toMatchObject({ name: 'Bread', qty: 3, refundedQty: 1, remainingQty: 2, paidCentavos: 33600, refundableCentavos: 22400 });
    expect((await lookupSales(pool, c.t)).length).toBeGreaterThan(0); // no invoice number: recent sales
  });
});
