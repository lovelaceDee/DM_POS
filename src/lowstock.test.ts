// Integration test: needs Postgres with db/schema.sql (incl. migration 004) loaded.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { createSale, SaleError } from './sales';
import { createProduct, updateProduct, adjustStock, receiveStock, inventory, lowStock, stockStatus, NewProduct, EditProduct, registerProducts } from './products';
import { importProducts } from './import';
import { registerAuth, signToken } from './auth';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
type Store = { tenantId: string; terminalId: string; userId: string; cashierId: string };
let A: Store, B: Store;
const np = (o: Record<string, unknown>) => NewProduct.parse({ name: 'Item', priceCentavos: 5000, ...o });

async function mkStore(name: string): Promise<Store> {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ($1,'1','x',true) RETURNING id`, [name]);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const terminalId = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'T') RETURNING id`, [tenantId, b]);
  const userId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  const cashierId = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  return { tenantId, terminalId, userId, cashierId };
}
const statusOf = async (s: Store, id: string) => (await inventory(pool, s.tenantId)).products.find((p) => p.id === id)!.status;
beforeAll(async () => { A = await mkStore('LS-A'); B = await mkStore('LS-B'); });
afterAll(() => pool.end());

describe('status rule', () => {
  it('only watches active products that have a reorder level', () => {
    expect(stockStatus(true, 10, null)).toBe('ok');   // no level: never warned, even at zero
    expect(stockStatus(true, 0, null)).toBe('ok');
    expect(stockStatus(true, 11, 10)).toBe('ok');
    expect(stockStatus(true, 10, 10)).toBe('low');    // exactly at the level counts as low
    expect(stockStatus(true, 0.5, 10)).toBe('low');
    expect(stockStatus(true, 0, 10)).toBe('out');
    expect(stockStatus(true, -2, 10)).toBe('out');    // sold below zero
    expect(stockStatus(true, 0, 0)).toBe('out');
    expect(stockStatus(true, 1, 0)).toBe('ok');
    expect(stockStatus(false, 0, 10)).toBe('ok');     // deactivated products are not chased
  });
});

describe('inventory and sales move the status', () => {
  it('goes ok -> low -> out as the product sells', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Rice', initialStock: 6, reorderLevel: 4 }));
    expect(p.reorder_level).toBe(4);
    expect(await statusOf(A, p.id)).toBe('ok');
    const sell = (qty: number) => createSale(pool, { tenantId: A.tenantId, terminalId: A.terminalId, cashierId: A.userId,
      items: [{ productId: p.id, qty }], payments: [{ method: 'cash', amountCentavos: 5000 * qty }] });
    await sell(2); expect(await statusOf(A, p.id)).toBe('low');   // 4 left = at the level
    await sell(3); expect(await statusOf(A, p.id)).toBe('low');   // 1 left
    await sell(1); expect(await statusOf(A, p.id)).toBe('out');   // 0 left
    await receiveStock(pool, A.tenantId, A.userId, { productId: p.id, qty: 20 });
    expect(await statusOf(A, p.id)).toBe('ok');
  });
  it('a product with no level is never listed, and neither is an inactive one', async () => {
    const free = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Untracked', initialStock: 0 }));
    const off = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Retired', initialStock: 0, reorderLevel: 5 }));
    await updateProduct(pool, A.tenantId, A.userId, off.id, { active: false });
    const names = (await lowStock(pool, A.tenantId)).items.map((i) => i.name);
    expect(names).not.toContain('Untracked'); expect(names).not.toContain('Retired');
    expect(await statusOf(A, free.id)).toBe('ok');
  });
  it('weighed products compare by weight', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Pork', unit: 'kg', isWeighed: true, initialStock: 5, reorderLevel: 2.5 }));
    await adjustStock(pool, A.tenantId, A.userId, { productId: p.id, qty: -2.5, reason: 'spoiled' });
    expect(await statusOf(A, p.id)).toBe('low');
    await adjustStock(pool, A.tenantId, A.userId, { productId: p.id, qty: -2.5, reason: 'spoiled' });
    expect(await statusOf(A, p.id)).toBe('out');
  });
});

describe('setting and clearing the level', () => {
  it('is audited with before and after, can be cleared with null, and ignores no-op edits', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Eggs', initialStock: 3 }));
    expect(p.reorder_level).toBeNull();
    const a = await updateProduct(pool, A.tenantId, A.userId, p.id, { reorderLevel: 5.00049 });
    expect(a.reorder_level).toBe(5);                              // rounded to 3 decimals
    expect(await statusOf(A, p.id)).toBe('low');
    await updateProduct(pool, A.tenantId, A.userId, p.id, { reorderLevel: 5 });   // same value: no change
    const b = await updateProduct(pool, A.tenantId, A.userId, p.id, { reorderLevel: null });
    expect(b.reorder_level).toBeNull();
    expect(await statusOf(A, p.id)).toBe('ok');
    const logs = (await pool.query(`SELECT detail FROM audit_log WHERE action='product.update' AND detail->>'id'=$1 ORDER BY created_at`, [p.id])).rows;
    expect(logs.length).toBe(2);
    expect(logs[0].detail.changes.reorderLevel).toEqual({ from: null, to: 5 });
    expect(logs[1].detail.changes.reorderLevel).toEqual({ from: 5, to: null });
  });
  it('rejects negative, absurd and non-number levels', () => {
    expect(() => EditProduct.parse({ reorderLevel: -1 })).toThrow();
    expect(() => EditProduct.parse({ reorderLevel: 1e9 })).toThrow();
    expect(() => EditProduct.parse({ reorderLevel: '5' })).toThrow();
    expect(() => NewProduct.parse({ name: 'x', priceCentavos: 1, reorderLevel: -0.001 })).toThrow();
  });
  it('the database itself refuses a negative level', async () => {
    const p = await createProduct(pool, A.tenantId, A.userId, np({ name: 'Guard' }));
    await expect(pool.query(`UPDATE products SET reorder_level = -1 WHERE id = $1`, [p.id])).rejects.toThrow(/check/i);
  });
});

describe('the low-stock list', () => {
  it('lists out-of-stock first, then the lowest relative to the level, and only this store', async () => {
    const S = await mkStore('LS-list');
    const mk = (name: string, stock: number, level: number) => createProduct(pool, S.tenantId, S.userId, np({ name, initialStock: stock, reorderLevel: level }));
    await mk('Fine', 50, 10); await mk('Half', 5, 10); await mk('Almost', 1, 10); await mk('Gone', 0, 10); await mk('Gone too', 0, 3);
    await mk('Zed', 5, 10); // ties with Half on ratio: name order breaks the tie
    await createProduct(pool, B.tenantId, B.userId, np({ name: 'Other store item', initialStock: 0, reorderLevel: 9 }));
    const r = await lowStock(pool, S.tenantId);
    expect(r.items.map((i) => i.name)).toEqual(['Gone', 'Gone too', 'Almost', 'Half', 'Zed']);
    expect(r.count).toBe(5); expect(r.outCount).toBe(2);
    expect(r.items[0]).toMatchObject({ status: 'out', stock: 0, reorderLevel: 10 });
  });
});

describe('CSV import', () => {
  it('reads a reorder column, leaves it alone when blank, and updates it when given', async () => {
    const S = await mkStore('LS-import');
    const run = (csv: string, commit = true) => importProducts(pool, S.tenantId, S.userId, csv, commit);
    const lvl = async (bc: string) => (await pool.query(`SELECT reorder_level r FROM products WHERE tenant_id=$1 AND barcode=$2`, [S.tenantId, bc])).rows[0]?.r;
    const dry = await run('name,price,barcode,reorder\nSugar,50,9001,12\nSalt,20,9002,', false);
    expect(dry.create).toBe(2); expect(await lvl('9001')).toBeUndefined();   // dry run writes nothing
    await run('name,price,barcode,reorder\nSugar,50,9001,12\nSalt,20,9002,');
    expect(Number(await lvl('9001'))).toBe(12); expect(await lvl('9002')).toBeNull();
    await run('name,price,barcode,reorder\nSugar,50,9001,\nSalt,20,9002,7.5');     // blank keeps 12; Salt gets 7.5
    expect(Number(await lvl('9001'))).toBe(12); expect(Number(await lvl('9002'))).toBe(7.5);
    const noCol = await run('name,price,barcode\nSugar,50,9001\nSalt,20,9002');     // no column at all: nothing changes
    expect(noCol.update).toBe(0);
    const bad = await run('name,price,barcode,reorder\nRice,50,9003,-3\nOil,40,9004,abc', false);
    expect(bad.errorCount).toBe(2); expect(bad.errors[0].message).toMatch(/reorder level/);
    const upd = await run('name,price,barcode,reorder\nSugar,50,9001,20', false);
    expect(upd.update).toBe(1);
  });
});

describe('over the web', () => {
  const app = Fastify();
  registerAuth(app, pool); registerProducts(app, pool);
  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof ZodError) return reply.code(400).send({ error: 'Invalid input' });
    if (e instanceof SaleError) return reply.code(422).send({ error: e.message });
    return reply.code(500).send({ error: String(e) });
  });
  const ck = (s: Store, role: string) => `pos_session=${signToken({ userId: role === 'cashier' ? s.cashierId : s.userId, tenantId: s.tenantId, role: role as any, name: 'x' })}`;
  it('managers see the list; cashiers get 403; the edit route saves and clears the level', async () => {
    const S = await mkStore('LS-web');
    const p = await createProduct(pool, S.tenantId, S.userId, np({ name: 'Milk', initialStock: 2, reorderLevel: 6 }));
    const get = (url: string, role: string) => app.inject({ method: 'GET', url, headers: { cookie: ck(S, role) } });
    expect((await get('/inventory/low', 'cashier')).statusCode).toBe(403);
    const r = await get('/inventory/low', 'manager');
    expect(r.statusCode).toBe(200); expect(r.json().items[0]).toMatchObject({ name: 'Milk', status: 'low' });
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/products/${p.id}`, headers: { cookie: ck(S, 'manager') }, payload });
    expect((await patch({ reorderLevel: 1 })).statusCode).toBe(200);
    expect((await get('/inventory/low', 'manager')).json().count).toBe(0);
    expect((await patch({ reorderLevel: -5 })).statusCode).toBe(400);
    expect((await patch({ reorderLevel: null })).json().reorder_level).toBeNull();
    expect((await get('/inventory', 'manager')).json().products[0]).toMatchObject({ status: 'ok', reorder_level: null });
  });
});
