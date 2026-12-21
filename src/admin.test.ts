// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { SaleError } from './sales';
import { registerAdmin } from './admin';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
const app = Fastify();
let A: { tenantId: string; term: string; owner: string; manager: string; cashier: string };
let B: { tenantId: string; term: string };

app.addHook('onRequest', async (req) => { const h = req.headers['x-session']; if (h) req.session = JSON.parse(String(h)); });
app.setErrorHandler((e, _req, reply) => {
  if (e instanceof ZodError) return reply.code(400).send({ error: 'Invalid input' });
  if (e instanceof SaleError) return reply.code(422).send({ error: e.message });
  return reply.code(500).send({ error: String(e) });
});
registerAdmin(app, pool);

const as = (t: { tenantId: string }, userId: string, role: string) => JSON.stringify({ userId, tenantId: t.tenantId, role, name: role });
const call = (method: 'GET' | 'PATCH', url: string, session: string, payload?: object) =>
  app.inject({ method, url, headers: { 'x-session': session }, payload });

async function mk(name: string) {
  const q = async (s: string, p: any[]) => (await pool.query(s, p)).rows[0].id as string;
  const tenantId = await q(`INSERT INTO tenants (registered_name,tin,address,vat_registered) VALUES ($1,'123-456-789-000','Davao',true) RETURNING id`, [name]);
  const b = await q(`INSERT INTO branches (tenant_id,name,address) VALUES ($1,'B','x') RETURNING id`, [tenantId]);
  const term = await q(`INSERT INTO terminals (tenant_id,branch_id,name) VALUES ($1,$2,'Counter 1') RETURNING id`, [tenantId, b]);
  const owner = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'O','owner','x') RETURNING id`, [tenantId]);
  const manager = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'M','manager','x') RETURNING id`, [tenantId]);
  const cashier = await q(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,'C','cashier','x') RETURNING id`, [tenantId]);
  return { tenantId, term, owner, manager, cashier };
}
beforeAll(async () => { A = await mk('Admin A'); B = await mk('Admin B'); });
afterAll(async () => { await app.close(); await pool.end(); });

const audit = async (tenantId: string, action: string) =>
  (await pool.query(`SELECT user_id, detail FROM audit_log WHERE tenant_id = $1 AND action = $2 ORDER BY id`, [tenantId, action])).rows;

describe('admin settings', () => {
  it('owner can read the store and its terminals', async () => {
    const r = await call('GET', '/admin/store', as(A, A.owner, 'owner'));
    expect(r.statusCode).toBe(200);
    expect(r.json().store).toMatchObject({ registeredName: 'Admin A', tin: '123-456-789-000', complianceMode: 'bir', vatRegistered: true });
    expect(r.json().terminals).toHaveLength(1);
  });

  it('managers and cashiers are refused, and nothing changes', async () => {
    for (const [uid, role] of [[A.manager, 'manager'], [A.cashier, 'cashier']]) {
      expect((await call('GET', '/admin/store', as(A, uid, role))).statusCode).toBe(403);
      expect((await call('PATCH', '/admin/store', as(A, uid, role), { complianceMode: 'basic' })).statusCode).toBe(403);
      expect((await call('PATCH', `/admin/terminals/${A.term}`, as(A, uid, role), { name: 'Hacked' })).statusCode).toBe(403);
    }
    const r = (await pool.query(`SELECT compliance_mode FROM tenants WHERE id = $1`, [A.tenantId])).rows[0];
    expect(r.compliance_mode).toBe('bir');
  });

  it('no session at all is refused too', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/store' })).statusCode).toBe(403);
  });

  it('owner switches to Basic and non-VAT, and the change is audited with before/after', async () => {
    const r = await call('PATCH', '/admin/store', as(A, A.owner, 'owner'), { complianceMode: 'basic', vatRegistered: false });
    expect(r.statusCode).toBe(200);
    expect(r.json().store).toMatchObject({ complianceMode: 'basic', vatRegistered: false });
    const a = await audit(A.tenantId, 'admin.store_updated');
    expect(a).toHaveLength(1);
    expect(a[0].user_id).toBe(A.owner);
    expect(a[0].detail.changes).toEqual({ complianceMode: ['bir', 'basic'], vatRegistered: [true, false] });
  });

  it('saving the same values again writes no audit entry', async () => {
    await call('PATCH', '/admin/store', as(A, A.owner, 'owner'), { complianceMode: 'basic', vatRegistered: false });
    expect(await audit(A.tenantId, 'admin.store_updated')).toHaveLength(1);
  });

  it('BIR mode needs a valid TIN, but Basic mode does not', async () => {
    const own = as(A, A.owner, 'owner');
    expect((await call('PATCH', '/admin/store', own, { tin: '' })).statusCode).toBe(200); // fine while in basic
    const bad = await call('PATCH', '/admin/store', own, { complianceMode: 'bir' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toMatch(/TIN/);
    expect((await call('PATCH', '/admin/store', own, { complianceMode: 'bir', tin: 'abc' })).statusCode).toBe(422);
    const ok = await call('PATCH', '/admin/store', own, { complianceMode: 'bir', tin: '987-654-321-000', vatRegistered: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().store).toMatchObject({ complianceMode: 'bir', tin: '987-654-321-000' });
  });

  it('rejects unknown fields, empty names and bad modes', async () => {
    const own = as(A, A.owner, 'owner');
    expect((await call('PATCH', '/admin/store', own, { tenantId: B.tenantId })).statusCode).toBe(400);
    expect((await call('PATCH', '/admin/store', own, { registeredName: '   ' })).statusCode).toBe(400);
    expect((await call('PATCH', '/admin/store', own, { complianceMode: 'lax' })).statusCode).toBe(400);
  });

  it('terminal BIR numbers can be set and cleared', async () => {
    const own = as(A, A.owner, 'owner');
    const r = await call('PATCH', `/admin/terminals/${A.term}`, own, { machineId: ' MIN-123 ', serialNo: 'SN9', permitNo: 'PTU-777' });
    expect(r.json().terminals[0]).toMatchObject({ machineId: 'MIN-123', serialNo: 'SN9', permitNo: 'PTU-777', name: 'Counter 1' });
    const cleared = await call('PATCH', `/admin/terminals/${A.term}`, own, { serialNo: '  ' });
    expect(cleared.json().terminals[0].serialNo).toBeNull();
    expect(await audit(A.tenantId, 'admin.terminal_updated')).toHaveLength(2);
  });

  it('an owner cannot touch another store, by settings or by terminal id', async () => {
    const ownA = as(A, A.owner, 'owner');
    const r = await call('PATCH', `/admin/terminals/${B.term}`, ownA, { name: 'Stolen' });
    expect(r.statusCode).toBe(404);
    expect((await pool.query(`SELECT name FROM terminals WHERE id = $1`, [B.term])).rows[0].name).toBe('Counter 1');
    await call('PATCH', '/admin/store', ownA, { registeredName: 'Renamed A' });
    expect((await pool.query(`SELECT registered_name FROM tenants WHERE id = $1`, [B.tenantId])).rows[0].registered_name).toBe('Admin B');
  });
});
