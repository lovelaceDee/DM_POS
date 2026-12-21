// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { parseCsv, parsePrice, importProducts } from './import';
import { SaleError } from './sales';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let t: { tenantId: string; userId: string }, other: string;
const stockOf = async (barcode: string) => Number((await pool.query(
  `SELECT COALESCE(SUM(m.qty_change),0) s FROM products p LEFT JOIN stock_movements m ON m.product_id=p.id WHERE p.tenant_id=$1 AND p.barcode=$2`, [t.tenantId, barcode])).rows[0].s);
const count = async (tenantId: string) => Number((await pool.query(`SELECT count(*) c FROM products WHERE tenant_id=$1`, [tenantId])).rows[0].c);

async function mk(name: string) {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ($1,'1','x',true) RETURNING id`, [name]);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  await pool.query(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T')`, [tenantId, b]);
  const userId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  return { tenantId, userId };
}
beforeAll(async () => { t = await mk('IMP'); other = (await mk('IMP2')).tenantId; });
afterAll(() => pool.end());

describe('CSV reader', () => {
  it('handles quotes, commas inside quotes, escaped quotes, CRLF and BOM', () => {
    expect(parseCsv('\ufeffname,price\r\n"Rice, 1kg",56\r\n"Say ""hi""",10\r\n')).toEqual([['name', 'price'], ['Rice, 1kg', '56'], ['Say "hi"', '10']]);
  });
  it('accepts semicolon files (some Excel locales) and skips blank lines', () => {
    expect(parseCsv('name;price\n\nBread;112\n')).toEqual([['name', 'price'], ['Bread', '112']]);
  });
  it('rejects an unclosed quote', () => { expect(() => parseCsv('name,price\n"oops,5')).toThrow(SaleError); });
  it('parses prices exactly, with no float errors', () => {
    expect(parsePrice('112')).toBe(11200);
    expect(parsePrice('₱1,200.50')).toBe(120050);
    expect(parsePrice('PHP 0.1')).toBe(10);
    expect(parsePrice('19.99')).toBe(1999);
    expect(parsePrice('-5')).toBeNull();
    expect(parsePrice('abc')).toBeNull();
    expect(parsePrice('')).toBeNull();
  });
});

describe('importProducts', () => {
  const csv = 'name,price,barcode,sku,unit,vat,stock,weighed\nBread,112,B1,S1,pc,vatable,50,no\nRice,56,B2,,pc,exempt,100,no\nPork,280.50,,P1,kg,exempt,20,yes\n';

  it('a dry run reports what would happen and writes nothing', async () => {
    const r = await importProducts(pool, t.tenantId, t.userId, csv, false);
    expect(r).toMatchObject({ rows: 3, create: 3, update: 0, unchanged: 0, errorCount: 0, committed: false });
    expect(await count(t.tenantId)).toBe(0);
  });

  it('commit creates products and starting stock', async () => {
    const r = await importProducts(pool, t.tenantId, t.userId, csv, true);
    expect(r.committed).toBe(true);
    expect(await count(t.tenantId)).toBe(3);
    expect(await stockOf('B1')).toBe(50);
    const pork = (await pool.query(`SELECT is_weighed, price_centavos, vat_type FROM products WHERE tenant_id=$1 AND sku='P1'`, [t.tenantId])).rows[0];
    expect(pork).toMatchObject({ is_weighed: true, vat_type: 'vat_exempt' });
    expect(Number(pork.price_centavos)).toBe(28050);
  });

  it('re-importing updates by barcode, audits price changes, and never touches stock', async () => {
    const again = 'name,price,barcode,sku,stock\nBread,120,B1,S1,999\nRice,56,B2,,999\n';
    const r = await importProducts(pool, t.tenantId, t.userId, again, true);
    expect(r).toMatchObject({ create: 0, update: 1, unchanged: 1, committed: true });
    expect(await stockOf('B1')).toBe(50);
    const a = (await pool.query(`SELECT detail FROM audit_log WHERE action='product.import' AND tenant_id=$1 ORDER BY id DESC LIMIT 1`, [t.tenantId])).rows[0].detail;
    expect(a.priceChanges[0]).toMatchObject({ from: 11200, to: 12000 });
  });

  it('a price-only file leaves VAT type, unit and weighed flag alone', async () => {
    const r = await importProducts(pool, t.tenantId, t.userId, 'name,price,sku\nPork,300,P1\n', true);
    expect(r).toMatchObject({ update: 1, committed: true });
    const p = (await pool.query(`SELECT price_centavos, vat_type, unit, is_weighed FROM products WHERE tenant_id=$1 AND sku='P1'`, [t.tenantId])).rows[0];
    expect(Number(p.price_centavos)).toBe(30000);
    expect(p).toMatchObject({ vat_type: 'vat_exempt', unit: 'kg', is_weighed: true });
  });

  it('any error blocks the whole import, even on commit, and lists row numbers', async () => {
    const before = await count(t.tenantId);
    const bad = 'name,price,barcode\nGood,10,G1\n,10,G2\nBadPrice,abc,G3\nDup,5,G1\n';
    const r = await importProducts(pool, t.tenantId, t.userId, bad, true);
    expect(r.committed).toBe(false);
    expect(r.errors.map((e) => e.row)).toEqual([3, 4, 5]);
    expect(await count(t.tenantId)).toBe(before);
  });

  it('refuses barcodes that Excel has turned into scientific notation', async () => {
    const r = await importProducts(pool, t.tenantId, t.userId, 'name,price,barcode\nX,1,4.8E+12\n', false);
    expect(r.errors[0].message).toMatch(/scientific notation/);
  });

  it('flags a barcode and SKU that point at two different existing products', async () => {
    const r = await importProducts(pool, t.tenantId, t.userId, 'name,price,barcode,sku\nMix,1,B1,P1\n', false);
    expect(r.errors[0].message).toMatch(/two different/);
  });

  it('needs name and price columns', async () => {
    await expect(importProducts(pool, t.tenantId, t.userId, 'item,cost\nA,1\n', false)).rejects.toBeInstanceOf(SaleError);
  });

  it('the same barcode in another store is a new product there, not an update', async () => {
    const r = await importProducts(pool, other, t.userId, 'name,price,barcode\nBread,112,B1\n', true);
    expect(r).toMatchObject({ create: 1, update: 0, committed: true });
  });

  it('imports 2000 products quickly', async () => {
    const lines = ['name,price,barcode,stock'];
    for (let i = 0; i < 2000; i++) lines.push(`Item ${i},${(i % 90) + 10},BULK${i},5`);
    const t0 = Date.now();
    const r = await importProducts(pool, t.tenantId, t.userId, lines.join('\n'), true);
    expect(r).toMatchObject({ create: 2000, committed: true });
    expect(Date.now() - t0).toBeLessThan(15000);
  });
});
