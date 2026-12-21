// Integration test: needs Postgres with db/schema.sql loaded.
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import Fastify from 'fastify';
import { createStore, setUserPin, listStores } from './onboard';
import { registerAuth } from './auth';
import { SaleError } from './sales';
import { ZodError } from 'zod';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
afterAll(() => pool.end());
const uniq = () => `OB-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = (o: Record<string, unknown> = {}) => ({ registeredName: uniq(), address: 'Davao City', mode: 'basic' as const, ownerName: 'Nena', ownerPin: '4821', ...o });
// Other test files create stores at the same time in the same database, so never count everything:
// look only at the one store name this test owns.
const made = async (name: string) => {
  const q = async (sql: string) => Number((await pool.query(sql, [name])).rows[0].c);
  return { tenants: await q(`SELECT count(*) c FROM tenants WHERE lower(registered_name) = lower($1)`),
    users: await q(`SELECT count(*) c FROM users WHERE tenant_id IN (SELECT id FROM tenants WHERE lower(registered_name) = lower($1))`),
    terminals: await q(`SELECT count(*) c FROM terminals WHERE tenant_id IN (SELECT id FROM tenants WHERE lower(registered_name) = lower($1))`),
    branches: await q(`SELECT count(*) c FROM branches WHERE tenant_id IN (SELECT id FROM tenants WHERE lower(registered_name) = lower($1))`) };
};

async function login(tenantId: string, userId: string, pin: string) {
  const app = Fastify(); registerAuth(app, pool);
  return app.inject({ method: 'POST', url: '/login', payload: { tenantId, userId, pin } });
}

describe('createStore', () => {
  it('creates the store, branch, terminal and an owner who can really log in', async () => {
    const r = await createStore(pool, base({ registeredName: uniq(), tin: '123-456-789-000', vatRegistered: true, mode: 'bir', machineId: 'M1', serialNo: 'S1', permitNo: 'P1' }));
    const t = (await pool.query(`SELECT * FROM tenants WHERE id=$1`, [r.tenantId])).rows[0];
    expect(t).toMatchObject({ compliance_mode: 'bir', vat_registered: true, tin: '123-456-789-000' });
    const term = (await pool.query(`SELECT * FROM terminals WHERE id=$1`, [r.terminalId])).rows[0];
    expect(term).toMatchObject({ tenant_id: r.tenantId, machine_id: 'M1', serial_no: 'S1', permit_no: 'P1', name: 'Counter 1', last_invoice_no: '0' });
    expect((await pool.query(`SELECT name FROM branches WHERE id=$1`, [r.branchId])).rows[0].name).toBe('Main');
    const u = (await pool.query(`SELECT role, active FROM users WHERE id=$1 AND tenant_id=$2`, [r.ownerId, r.tenantId])).rows[0];
    expect(u).toEqual({ role: 'owner', active: true });
    expect(r.loginPath).toBe(`/login?tenantId=${r.tenantId}`);
    expect((await login(r.tenantId, r.ownerId, '4821')).statusCode).toBe(200);
    expect((await login(r.tenantId, r.ownerId, '4822')).statusCode).not.toBe(200);
  });
  it('Basic stores may leave the TIN blank; BIR stores may not', async () => {
    const ok = await createStore(pool, base({ tin: '' }));
    expect((await pool.query(`SELECT tin FROM tenants WHERE id=$1`, [ok.tenantId])).rows[0].tin).toBe('');
    await expect(createStore(pool, base({ mode: 'bir', tin: '' }))).rejects.toThrow(/TIN/);
    await expect(createStore(pool, base({ mode: 'bir', tin: 'abc' }))).rejects.toThrow(/TIN/);
    await expect(createStore(pool, base({ mode: 'basic', tin: 'junk!' }))).rejects.toThrow(/TIN/);
  });
  it('refuses weak or malformed PINs and missing details, and creates nothing', async () => {
    const name = uniq();
    for (const pin of ['1111', '1234', '4321', '12', '123456789', 'abcd', '48 21']) await expect(createStore(pool, base({ registeredName: name, ownerPin: pin }))).rejects.toThrow();
    await expect(createStore(pool, base({ registeredName: name, address: '' }))).rejects.toBeInstanceOf(ZodError);
    await expect(createStore(pool, base({ registeredName: name, ownerName: '' }))).rejects.toBeInstanceOf(ZodError);
    await expect(createStore(pool, base({ registeredName: name, mode: 'other' }) as any)).rejects.toBeInstanceOf(ZodError);
    await expect(createStore(pool, base({ registeredName: name, surprise: 1 }) as any)).rejects.toBeInstanceOf(ZodError);
    await expect(createStore(pool, base({ registeredName: '  ' }))).rejects.toBeInstanceOf(ZodError);
    expect(await made(name)).toEqual({ tenants: 0, users: 0, terminals: 0, branches: 0 });
  });
  it('refuses a duplicate store name (any letter case) and creates nothing extra', async () => {
    const name = uniq();
    await createStore(pool, base({ registeredName: name }));
    await expect(createStore(pool, base({ registeredName: name.toLowerCase() }))).rejects.toThrow(/already exists/);
    expect(await made(name)).toEqual({ tenants: 1, users: 1, terminals: 1, branches: 1 });
  });
  it('two onboardings of the same name at the same moment: exactly one wins', async () => {
    const name = uniq();
    const res = await Promise.allSettled(Array.from({ length: 6 }, () => createStore(pool, base({ registeredName: name }))));
    expect(res.filter((x) => x.status === 'fulfilled').length).toBe(1);
    expect(res.filter((x) => x.status === 'rejected').every((x: any) => x.reason instanceof SaleError)).toBe(true);
    expect(Number((await pool.query(`SELECT count(*) c FROM tenants WHERE registered_name=$1`, [name])).rows[0].c)).toBe(1);
  });
  it('warns when VAT is ticked on a Basic store, and never logs the PIN', async () => {
    const r = await createStore(pool, base({ vatRegistered: true }));
    expect(r.notes.join(' ')).toMatch(/Basic mode/);
    const log = (await pool.query(`SELECT detail FROM audit_log WHERE tenant_id=$1 AND action='tenant.created'`, [r.tenantId])).rows;
    expect(log.length).toBe(1);
    expect(JSON.stringify(log[0].detail)).not.toContain('4821');
  });
  it('the owner PIN is stored hashed', async () => {
    const r = await createStore(pool, base());
    const h = (await pool.query(`SELECT pin_hash FROM users WHERE id=$1`, [r.ownerId])).rows[0].pin_hash as string;
    expect(h).not.toContain('4821'); expect(h.length).toBeGreaterThan(30);
  });
});

describe('setUserPin', () => {
  it('resets the right person in the right store when two stores both have an "Owner"', async () => {
    const a = await createStore(pool, base({ ownerName: 'Owner' })), b = await createStore(pool, base({ ownerName: 'Owner' }));
    const r = await setUserPin(pool, a.tenantId, 'owner', '7391');
    expect(r.name).toBe('Owner');
    expect((await login(a.tenantId, a.ownerId, '7391')).statusCode).toBe(200);
    expect((await login(a.tenantId, a.ownerId, '4821')).statusCode).not.toBe(200);
    expect((await login(b.tenantId, b.ownerId, '4821')).statusCode).toBe(200); // the other store is untouched
  });
  it('finds a store by exact name too, and refuses unknown stores, unknown or deactivated users, weak PINs', async () => {
    const name = uniq();
    const s = await createStore(pool, base({ registeredName: name }));
    await setUserPin(pool, name.toUpperCase(), 'Nena', '7391');
    await expect(setUserPin(pool, 'No Such Store', 'Nena', '7391')).rejects.toThrow(/No store found/);
    await expect(setUserPin(pool, s.tenantId, 'Nobody', '7391')).rejects.toThrow(/No user named/);
    await expect(setUserPin(pool, s.tenantId, 'Nena', '1234')).rejects.toThrow(/easy to guess/);
    await expect(setUserPin(pool, s.tenantId, 'Nena', '12')).rejects.toThrow(/4 to 8/);
    await pool.query(`UPDATE users SET active=false WHERE id=$1`, [s.ownerId]);
    await expect(setUserPin(pool, s.tenantId, 'Nena', '7391')).rejects.toThrow(/deactivated/);
  });
  it('audits the reset without the PIN', async () => {
    const s = await createStore(pool, base());
    await setUserPin(pool, s.tenantId, 'Nena', '7391');
    const log = (await pool.query(`SELECT detail FROM audit_log WHERE tenant_id=$1 AND action='staff.pin_reset_by_operator'`, [s.tenantId])).rows;
    expect(log.length).toBe(1); expect(JSON.stringify(log[0].detail)).not.toContain('7391');
  });
});

describe('listStores', () => {
  it('shows the new store with its owner, staff count and zero sales', async () => {
    const s = await createStore(pool, base({ mode: 'bir', tin: '123-456-789-000', vatRegistered: true }));
    const row = (await listStores(pool)).find((x) => x.id === s.tenantId)!;
    expect(row).toMatchObject({ mode: 'bir', vat: true, owners: 'Nena', staff: 1, products: 0, sales: 0, lastSale: null });
  });
});
