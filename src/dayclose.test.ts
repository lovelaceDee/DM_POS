// Integration test: needs Postgres with db/schema.sql (incl. migrations 002 and 003) loaded.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { createSale, SaleError } from './sales';
import { voidSale } from './voids';
import { refundSale } from './refunds';
import { closeDay, computeClose, registerDayClose } from './dayclose';
import { registerAuth, signToken, hashPin } from './auth';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
let t: string, b: string, t2: string, term2: string, cashier: string, mgr: string, owner: string, bread: string, mgr2: string;
afterAll(() => pool.end());

beforeAll(async () => {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  t = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ('Close Inc','1','x',true) RETURNING id`, []);
  b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [t]);
  cashier = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier',$2) RETURNING id`, [t, hashPin('2468')]);
  mgr = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager',$2) RETURNING id`, [t, hashPin('2468')]);
  owner = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'O','owner',$2) RETURNING id`, [t, hashPin('2468')]);
  bread = await q(`INSERT INTO products (tenant_id,name,price_centavos,vat_type) VALUES ($1,'Bread',11200,'vatable') RETURNING id`, [t]);
  t2 = await q(`INSERT INTO tenants (registered_name,tin,address) VALUES ('Other','1','x') RETURNING id`, []);
  const b2 = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [t2]);
  term2 = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'Other T') RETURNING id`, [t2, b2]);
  mgr2 = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M2','manager',$2) RETURNING id`, [t2, hashPin('2468')]);
});

const newTerminal = async () => (await pool.query(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,$3) RETURNING id`, [t, b, 'T' + Math.random()])).rows[0].id as string;
const sell = (term: string, amount: number, method: 'cash' | 'gcash' = 'cash', qty = 1, pay?: number) =>
  createSale(pool, { tenantId: t, terminalId: term, cashierId: cashier, items: [{ productId: bread, qty }], payments: [{ method, amountCentavos: pay ?? amount }] });
const close = (term: string, counted: number, over: object = {}) =>
  closeDay(pool, { tenantId: t, terminalId: term, closedBy: mgr, countedCashCentavos: counted, leftInDrawerCentavos: 0, ...over } as any);
const row = async (id: string) => (await pool.query(`SELECT * FROM day_closes WHERE id = $1`, [id])).rows[0];
const itemOf = async (saleId: string) => (await pool.query(`SELECT id FROM sale_items WHERE sale_id = $1`, [saleId])).rows[0].id as string;

describe('what the drawer should hold', () => {
  it('counts cash sales (net of change), ignores GCash, and balances when the count matches', async () => {
    const T = await newTerminal();
    await sell(T, 22400, 'cash', 2, 30000);      // paid 300, change 76 -> only 224 stays in the drawer
    await sell(T, 11200, 'gcash');
    const c = await close(T, 22400);
    expect(c).toMatchObject({ closeNo: 1, expectedCash: 22400, difference: 0 });
    const r = await row(c.closeId);
    expect(r.summary).toMatchObject({ salesCount: 2, netSales: 33600, paymentsByMethod: { cash: 22400, gcash: 11200 } });
    expect(r.period_start).toBeNull();
  });

  it('a sale that was voided leaves the drawer: sold and voided in the same period nets to zero', async () => {
    const T = await newTerminal();
    const s = await sell(T, 11200);
    await sell(T, 11200);
    await voidSale(pool, { tenantId: t, saleId: s.saleId, approvedBy: mgr, reason: 'mistake' });
    const c = await close(T, 11200);
    expect(c.expectedCash).toBe(11200);
    expect((await row(c.closeId)).summary).toMatchObject({ salesCount: 1, voidCount: 1 });
  });

  it('cash refunds come out of the drawer, GCash refunds do not', async () => {
    const T = await newTerminal();
    const s = await sell(T, 33600, 'cash', 3);
    const item = await itemOf(s.saleId);
    const refund = (method: 'cash' | 'gcash') => refundSale(pool, { tenantId: t, saleId: s.saleId, approvedBy: mgr, reason: 'returned', method, items: [{ saleItemId: item, qty: 1, restock: true }] });
    await refund('cash'); await refund('gcash');
    const c = await close(T, 22400);
    expect(c.expectedCash).toBe(33600 - 11200);
    expect((await row(c.closeId)).summary).toMatchObject({ refundCount: 2, refundTotal: 22400, refundsByMethod: { cash: 11200, gcash: 11200 } });
  });
});

describe('closes follow each other with no gaps and no overlaps', () => {
  it('the next close starts where the last ended, with the float left in the drawer', async () => {
    const T = await newTerminal();
    await sell(T, 11200);
    const c1 = await close(T, 11200, { leftInDrawerCentavos: 5000 });
    await sell(T, 22400, 'cash', 2);
    const c2 = await close(T, 27400);
    expect(c2).toMatchObject({ closeNo: 2, expectedCash: 5000 + 22400, difference: 0 });
    const [r1, r2] = [await row(c1.closeId), await row(c2.closeId)];
    expect(r2.period_start.getTime()).toBe(r1.period_end.getTime());
    expect(Number(r2.opening_float_centavos)).toBe(5000);
    expect(r2.summary.salesCount).toBe(1); // the first sale is not counted twice
  });

  it('a sale voided after a close is taken out in the NEXT close, when the cash actually went back', async () => {
    const T = await newTerminal();
    const s = await sell(T, 11200);
    const c1 = await close(T, 11200, { leftInDrawerCentavos: 11200 });
    expect(c1.expectedCash).toBe(11200);
    await voidSale(pool, { tenantId: t, saleId: s.saleId, approvedBy: mgr, reason: 'late void' });
    const c2 = await close(T, 0);
    expect(c2.expectedCash).toBe(0);
    expect(c2.difference).toBe(0);
  });

  it('sales running at the same moment as closes each land in exactly one close', async () => {
    const T = await newTerminal();
    const N = 24;
    const sales = Array.from({ length: N }, () => sell(T, 11200));
    const closes = [];
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 4)); closes.push(await close(T, 0, { note: 'race test' })); }
    await Promise.all(sales);
    closes.push(await close(T, 0, { note: 'final' }));
    const r = (await pool.query(`SELECT sum(cash_sales_centavos)::bigint cash, sum((summary->>'salesCount')::int)::int cnt FROM day_closes WHERE terminal_id = $1`, [T])).rows[0];
    expect(Number(r.cash)).toBe(N * 11200);
    expect(r.cnt).toBe(N);
  });
});

describe('counting rules', () => {
  it('a difference needs an explanation; short and over are recorded with their sign', async () => {
    const T = await newTerminal();
    await sell(T, 11200);
    await expect(close(T, 11000)).rejects.toThrow(/explaining the difference/);
    const short = await close(T, 11000, { note: 'gave wrong change' });
    expect(short.difference).toBe(-200);
    await sell(T, 11200);
    const over = await close(T, 11500, { note: 'found a stray 3 pesos', leftInDrawerCentavos: 11000 });
    expect(over.difference).toBe(11500 - (11000 * 0 + 11200)); // nothing was left from close 1 (left = 0)
    expect(over.difference).toBeGreaterThan(0);
  });

  it('refuses to leave more in the drawer than was counted, and nothing is saved', async () => {
    const T = await newTerminal();
    await sell(T, 11200);
    await expect(close(T, 11200, { leftInDrawerCentavos: 20000 })).rejects.toThrow(/more in the drawer/);
    expect((await pool.query(`SELECT count(*)::int n FROM day_closes WHERE terminal_id = $1`, [T])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT last_close_no n FROM terminals WHERE id = $1`, [T])).rows[0].n).toBe('0');
  });

  it('only a manager or owner can close; another store\'s terminal is refused', async () => {
    const T = await newTerminal();
    await expect(close(T, 0, { closedBy: cashier })).rejects.toThrow(/manager or owner/);
    expect((await close(T, 0, { closedBy: owner })).closeNo).toBe(1);
    await expect(close(term2, 0)).rejects.toThrow(/Unknown terminal/);
  });

  it('a preview changes nothing and matches the real close', async () => {
    const T = await newTerminal();
    await sell(T, 11200);
    const p = await computeClose(pool, t, T, null);
    expect(p.expectedCash).toBe(11200);
    expect((await pool.query(`SELECT count(*)::int n FROM day_closes WHERE terminal_id = $1`, [T])).rows[0].n).toBe(0);
    expect((await close(T, 11200)).expectedCash).toBe(p.expectedCash);
  });

  it('close records cannot be changed or deleted', async () => {
    await expect(pool.query(`UPDATE day_closes SET counted_cash_centavos = 0`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM day_closes`)).rejects.toThrow(/append-only/);
  });
});

describe('over the web', () => {
  const app = Fastify();
  registerAuth(app, pool); registerDayClose(app, pool);
  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof ZodError) return reply.code(400).send({ error: 'Invalid input' });
    if (e instanceof SaleError) return reply.code(422).send({ error: e.message });
    return reply.code(500).send({ error: String(e) });
  });
  const ck = (userId: string, tenantId: string, role: string) => `pos_session=${signToken({ userId, tenantId, role: role as any, name: 'x' })}`;
  const call = (method: 'GET' | 'POST', url: string, cookie: string, payload?: object) => app.inject({ method, url, headers: { cookie }, payload });

  it('managers can preview, close and print; cashiers and other stores cannot', async () => {
    const T = await newTerminal();
    await sell(T, 11200);
    const m = ck(mgr, t, 'manager'), c = ck(cashier, t, 'cashier'), other = ck(mgr2, t2, 'manager');
    expect((await call('GET', `/closing/preview?terminalId=${T}`, c)).statusCode).toBe(403);
    const pv = await call('GET', `/closing/preview?terminalId=${T}`, m);
    expect(pv.statusCode).toBe(200); expect(pv.json().expectedCash).toBe(11200);
    expect((await call('POST', '/closing', c, { terminalId: T, countedCashCentavos: 11200, leftInDrawerCentavos: 0 })).statusCode).toBe(403);
    expect((await call('GET', `/closing/preview?terminalId=${T}`, other)).statusCode).toBe(422); // not their terminal
    const done = await call('POST', '/closing', m, { terminalId: T, countedCashCentavos: 11200, leftInDrawerCentavos: 0, closedBy: cashier, tenantId: t2 });
    expect(done.statusCode).toBe(400); // forged fields are rejected outright
    const ok = await call('POST', '/closing', m, { terminalId: T, countedCashCentavos: 11200, leftInDrawerCentavos: 0 });
    expect(ok.statusCode).toBe(201);
    const slip = await call('GET', `/closing/${ok.json().closeId}`, m);
    expect(slip.statusCode).toBe(200); expect(slip.body).toContain('NOT A BIR X/Z READING');
    expect((await call('GET', `/closing/${ok.json().closeId}`, other)).statusCode).toBe(404);
    expect((await call('GET', `/closing/history?terminalId=${T}`, m)).json()[0]).toMatchObject({ closeNo: 1, difference: 0 });
  });
});
