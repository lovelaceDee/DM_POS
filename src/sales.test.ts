// Integration test: needs Postgres with db/schema.sql loaded. Uses TEST_DATABASE_URL (default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { createSale, SaleError } from './sales';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let ctx: { tenantId: string; terminalId: string; cashierId: string; bread: string; rice: string };

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('T','1','x',true) RETURNING id`, []);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T1') RETURNING id`, [tenantId, b]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
  const rice = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Rice',5600,'vat_exempt') RETURNING id`, [tenantId]);
  ctx = { tenantId, terminalId, cashierId, bread, rice };
});
afterAll(() => pool.end());

describe('createSale', () => {
  it('records a sale with sequential invoice numbers, VAT split, change and stock', async () => {
    const base = { tenantId: ctx.tenantId, terminalId: ctx.terminalId, cashierId: ctx.cashierId };
    const a = await createSale(pool, { ...base, items: [{ productId: ctx.bread, qty: 1 }, { productId: ctx.rice, qty: 2 }],
      payments: [{ method: 'cash', amountCentavos: 30000 }] });
    expect(a.invoiceNo).toBe(1);
    expect(a.totals.total).toBe(22400);
    expect(a.totals.vatAmount).toBe(1200);
    expect(a.changeCentavos).toBe(7600);

    const b = await createSale(pool, { ...base, items: [{ productId: ctx.bread, qty: 1 }],
      payments: [{ method: 'gcash', amountCentavos: 11200 }] });
    expect(b.invoiceNo).toBe(2);

    const paid = await pool.query(`SELECT SUM(amount_centavos)::int s FROM payments WHERE sale_id=$1`, [a.saleId]);
    expect(paid.rows[0].s).toBe(22400);
    const stock = await pool.query(
      `SELECT SUM(qty_change)::float s FROM stock_movements WHERE product_id=$1`, [ctx.bread]);
    expect(stock.rows[0].s).toBe(-2);
  });

  it('applies Senior/PWD discount and records the ID', async () => {
    const r = await createSale(pool, {
      tenantId: ctx.tenantId, terminalId: ctx.terminalId, cashierId: ctx.cashierId,
      items: [{ productId: ctx.bread, qty: 1 }],
      seniorPwd: { kind: 'senior', customerName: 'Juan Dela Cruz', idNo: 'SC-123' },
      payments: [{ method: 'cash', amountCentavos: 8000 }],
    });
    expect(r.totals.total).toBe(8000);
    const d = await pool.query(`SELECT amount_centavos, customer_id_no FROM sale_discounts WHERE sale_id=$1`, [r.saleId]);
    expect(d.rows[0]).toEqual({ amount_centavos: '2000', customer_id_no: 'SC-123' });
  });

  it('rejects underpayment and rolls back (no invoice number is burned)', async () => {
    const base = { tenantId: ctx.tenantId, terminalId: ctx.terminalId, cashierId: ctx.cashierId };
    const before = (await pool.query(`SELECT last_invoice_no n FROM terminals WHERE id=$1`, [ctx.terminalId])).rows[0].n;
    await expect(createSale(pool, { ...base, items: [{ productId: ctx.bread, qty: 1 }],
      payments: [{ method: 'cash', amountCentavos: 100 }] })).rejects.toBeInstanceOf(SaleError);
    const after = (await pool.query(`SELECT last_invoice_no n FROM terminals WHERE id=$1`, [ctx.terminalId])).rows[0].n;
    expect(after).toBe(before);
  });

  it('cannot edit a recorded sale item (append-only)', async () => {
    await expect(pool.query(`UPDATE sale_items SET qty = 99`)).rejects.toThrow(/append-only/);
  });

  it('two simultaneous sales never share an invoice number', async () => {
    const base = { tenantId: ctx.tenantId, terminalId: ctx.terminalId, cashierId: ctx.cashierId };
    const mk = () => createSale(pool, { ...base, items: [{ productId: ctx.rice, qty: 1 }],
      payments: [{ method: 'cash', amountCentavos: 5600 }] });
    const rs = await Promise.all([mk(), mk(), mk(), mk(), mk()]);
    expect(new Set(rs.map((r) => r.invoiceNo)).size).toBe(5);
  });
});
