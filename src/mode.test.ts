// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { createSale } from './sales';
import { loadTenantTax } from './mode';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
afterAll(() => pool.end());

async function store(mode: 'bir' | 'basic', vat: boolean) {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered,compliance_mode) VALUES ('M','1','x',$1,$2) RETURNING id`, [vat, mode]);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  const bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [tenantId]);
  const sell = (senior = false) => createSale(pool, { tenantId, terminalId, cashierId, items: [{ productId: bread, qty: 1 }],
    ...(senior ? { seniorPwd: { kind: 'senior' as const, customerName: 'J', idNo: '1' } } : {}),
    payments: [{ method: 'cash' as const, amountCentavos: 20000 }] });
  return { tenantId, sell };
}

describe('compliance modes', () => {
  it('bir + VAT-registered splits VAT', async () => {
    const r = await (await store('bir', true)).sell();
    expect(r.totals).toMatchObject({ vatableSales: 10000, vatAmount: 1200, vatExemptSales: 0, total: 11200 });
  });
  it('bir + NOT VAT-registered charges no VAT', async () => {
    const r = await (await store('bir', false)).sell();
    expect(r.totals).toMatchObject({ vatAmount: 0, vatableSales: 0, vatExemptSales: 11200, total: 11200 });
  });
  it('basic mode charges no VAT and records plain sales', async () => {
    const s = await store('basic', true);   // even a VAT flag is ignored in basic mode
    const r = await s.sell();
    expect(r.totals).toMatchObject({ vatAmount: 0, vatableSales: 0, total: 11200 });
    const t = await loadTenantTax(pool, s.tenantId);
    expect(t).toEqual({ mode: 'basic', taxable: false });
    const it = (await pool.query(`SELECT vat_type FROM sale_items WHERE sale_id=$1`, [r.saleId])).rows[0];
    expect(it.vat_type).toBe('vat_exempt');
  });
  it('basic mode senior/PWD discount is a flat 20% (no VAT to remove)', async () => {
    const r = await (await store('basic', false)).sell(true);
    expect(r.totals).toMatchObject({ discountTotal: 2240, total: 8960 });
  });
});
