// Integration test: needs Postgres with db/schema.sql loaded (TEST_DATABASE_URL, default postgres://localhost/pos_test).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { SaleError } from './sales';
import { registerAuth, signToken, hashPin, throttle } from './auth';
import { registerStaff, weakPin } from './staff';

const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgres://localhost/pos_test' });
const app = Fastify();
registerAuth(app, pool);
registerStaff(app, pool);
app.setErrorHandler((e, _req, reply) => {
  if (e instanceof ZodError) return reply.code(400).send({ error: 'Invalid input' });
  if (e instanceof SaleError) return reply.code(422).send({ error: e.message });
  return reply.code(500).send({ error: String(e) });
});

type U = { id: string; role: 'owner' | 'manager' | 'cashier'; name: string };
let T: string, O: U, M: U, C: U, C2: U, T2: string, O2: U;

async function mkUser(tenantId: string, name: string, role: U['role'], pin = '2468'): Promise<U> {
  const id = (await pool.query(`INSERT INTO users (tenant_id,name,role,pin_hash) VALUES ($1,$2,$3,$4) RETURNING id`, [tenantId, name, role, hashPin(pin)])).rows[0].id;
  return { id, role, name };
}
beforeAll(async () => {
  T = (await pool.query(`INSERT INTO tenants (registered_name,tin,address) VALUES ('Staff A','1','x') RETURNING id`)).rows[0].id;
  T2 = (await pool.query(`INSERT INTO tenants (registered_name,tin,address) VALUES ('Staff B','1','x') RETURNING id`)).rows[0].id;
  O = await mkUser(T, 'Olga Owner', 'owner'); M = await mkUser(T, 'Marco Manager', 'manager');
  C = await mkUser(T, 'Cathy Cashier', 'cashier'); C2 = await mkUser(T, 'Carl Cashier', 'cashier');
  O2 = await mkUser(T2, 'Other Owner', 'owner');
});
afterAll(async () => { await app.close(); await pool.end(); });

// Stale-role tokens on purpose: the server must use the live database role, not what the token says.
const cookie = (u: U, tenantId = T, role = u.role) => `pos_session=${signToken({ userId: u.id, tenantId, role, name: u.name })}`;
const call = (method: 'GET' | 'POST' | 'PATCH', url: string, u: U, payload?: object, tenantId = T) =>
  app.inject({ method, url, headers: { cookie: cookie(u, tenantId) }, payload });
const login = (tenantId: string, userId: string, pin: string) =>
  app.inject({ method: 'POST', url: '/login', payload: { tenantId, userId, pin } });
const audit = async (action: string) => (await pool.query(`SELECT detail FROM audit_log WHERE tenant_id = $1 AND action = $2 ORDER BY id`, [T, action])).rows;

describe('weak PINs', () => {
  it('rejects repeats and straight runs, accepts ordinary PINs', () => {
    for (const p of ['1111', '0000', '123456', '1234', '4321', '8765']) expect(weakPin(p)).toBe(true);
    for (const p of ['2468', '1357', '9021', '135790']) expect(weakPin(p)).toBe(false);
  });
});

describe('who may do what', () => {
  it('cashiers cannot use any staff function', async () => {
    expect((await call('GET', '/staff', C)).statusCode).toBe(403);
    expect((await call('POST', '/staff', C, { name: 'X', role: 'cashier', pin: '2468' })).statusCode).toBe(403);
    expect((await call('PATCH', `/staff/${C2.id}`, C, { active: false })).statusCode).toBe(403);
    expect((await call('POST', `/staff/${C2.id}/pin`, C, { pin: '2468' })).statusCode).toBe(403);
  });

  it('a manager sees staff, and can add a cashier but not a manager or owner', async () => {
    expect((await call('GET', '/staff', M)).json().staff.length).toBeGreaterThanOrEqual(4);
    expect((await call('POST', '/staff', M, { name: 'New Cashier', role: 'cashier', pin: '2468' })).statusCode).toBe(201);
    expect((await call('POST', '/staff', M, { name: 'Sneaky', role: 'manager', pin: '2468' })).statusCode).toBe(403);
    expect((await call('POST', '/staff', M, { name: 'Sneakier', role: 'owner', pin: '2468' })).statusCode).toBe(403);
  });

  it('a manager cannot edit the owner, another manager, or anyone\'s role; and cannot touch themselves', async () => {
    expect((await call('PATCH', `/staff/${O.id}`, M, { active: false })).statusCode).toBe(403);
    expect((await call('POST', `/staff/${O.id}/pin`, M, { pin: '2468' })).statusCode).toBe(403);
    expect((await call('PATCH', `/staff/${C2.id}`, M, { role: 'manager' })).statusCode).toBe(403);
    expect((await call('PATCH', `/staff/${M.id}`, M, { name: 'Marco Boss' })).statusCode).toBe(403);
    expect((await pool.query(`SELECT role FROM users WHERE id = $1`, [C2.id])).rows[0].role).toBe('cashier');
  });

  it('the list marks who the caller can manage', async () => {
    const l = (await call('GET', '/staff', M)).json();
    const by = (id: string) => l.staff.find((s: any) => s.id === id);
    expect(by(C.id).canManage).toBe(true);
    expect(by(O.id).canManage).toBe(false);
    expect(by(M.id).canManage).toBe(false);
  });
});

describe('adding staff', () => {
  it('the new person can log in with their PIN, and the PIN is stored hashed and never logged', async () => {
    const r = await call('POST', '/staff', O, { name: 'Nina New', role: 'cashier', pin: '9021' });
    expect(r.statusCode).toBe(201);
    expect(JSON.stringify(r.json())).not.toContain('9021');
    const id = r.json().id;
    expect((await login(T, id, '9021')).statusCode).toBe(200);
    expect((await login(T, id, '9022')).statusCode).toBe(401);
    expect((await pool.query(`SELECT pin_hash FROM users WHERE id = $1`, [id])).rows[0].pin_hash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(await audit('staff.created'))).not.toContain('9021');
    expect((await audit('staff.created')).length).toBeGreaterThan(0);
  });

  it('rejects duplicate names (any capitalisation), weak PINs and malformed PINs', async () => {
    const dup = await call('POST', '/staff', O, { name: '  cathy cashier ', role: 'cashier', pin: '2468' });
    expect(dup.statusCode).toBe(422); expect(dup.json().error).toMatch(/already/);
    expect((await call('POST', '/staff', O, { name: 'Weak One', role: 'cashier', pin: '1234' })).statusCode).toBe(422);
    expect((await call('POST', '/staff', O, { name: 'Short', role: 'cashier', pin: '12' })).statusCode).toBe(400);
    expect((await call('POST', '/staff', O, { name: 'Letters', role: 'cashier', pin: 'abcd' })).statusCode).toBe(400);
    expect((await call('POST', '/staff', O, { name: 'Extra', role: 'cashier', pin: '2468', tenantId: T2 })).statusCode).toBe(400);
  });
});

describe('deactivating and changing roles takes effect at once', () => {
  it('a deactivated person\'s existing login stops working immediately, and they cannot log in again', async () => {
    const x = await mkUser(T, 'Fired Frank', 'cashier');
    expect((await call('GET', '/me', x)).statusCode).not.toBe(401);
    expect((await call('PATCH', `/staff/${x.id}`, M, { active: false })).statusCode).toBe(200);
    expect((await call('GET', '/me', x)).statusCode).toBe(401);
    expect((await login(T, x.id, '2468')).statusCode).toBe(401);
    expect((await call('PATCH', `/staff/${x.id}`, M, { active: true })).statusCode).toBe(200);
    expect((await login(T, x.id, '2468')).statusCode).toBe(200);
  });

  it('only the owner changes roles, and a demoted manager loses manager pages at once', async () => {
    const y = await mkUser(T, 'Yolanda Mgr', 'manager');
    expect((await call('GET', '/staff', y)).statusCode).toBe(200);
    expect((await call('PATCH', `/staff/${y.id}`, O, { role: 'cashier' })).statusCode).toBe(200);
    expect((await call('GET', '/staff', y)).statusCode).toBe(403); // token still says "manager"
    const changes = (await audit('staff.updated')).map((a: any) => a.detail.changes);
    expect(changes.some((c: any) => c.role?.[0] === 'manager' && c.role?.[1] === 'cashier')).toBe(true);
  });

  it('nobody can change their own role or deactivate themselves', async () => {
    const r = await call('PATCH', `/staff/${O.id}`, O, { active: false });
    expect(r.statusCode).toBe(422); expect(r.json().error).toMatch(/yourself|own/);
    expect((await call('PATCH', `/staff/${O.id}`, O, { role: 'cashier' })).statusCode).toBe(422);
    expect((await pool.query(`SELECT role, active FROM users WHERE id = $1`, [O.id])).rows[0]).toEqual({ role: 'owner', active: true });
  });

  it('the store always keeps an active owner', async () => {
    const o2 = await mkUser(T, 'Second Owner', 'owner');
    expect((await call('PATCH', `/staff/${o2.id}`, O, { active: false })).statusCode).toBe(200);
    // O is now the only owner; nobody else can remove O, and O cannot remove self.
    expect((await call('PATCH', `/staff/${O.id}`, O, { active: false })).statusCode).toBe(422);
    const owners = (await pool.query(`SELECT count(*)::int n FROM users WHERE tenant_id = $1 AND role = 'owner' AND active`, [T])).rows[0].n;
    expect(owners).toBe(1);
  });
});

describe('PIN resets', () => {
  it('a manager can reset a cashier\'s PIN; the old PIN stops working and a lockout is cleared', async () => {
    for (let i = 0; i < 5; i++) await login(T, C.id, '0099'); // wrong PINs -> locked out
    expect((await login(T, C.id, '2468')).statusCode).toBe(429);
    const r = await call('POST', `/staff/${C.id}/pin`, M, { pin: '8642' });
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(r.json())).not.toContain('8642');
    expect((await login(T, C.id, '8642')).statusCode).toBe(200);
    expect((await login(T, C.id, '2468')).statusCode).toBe(401);
    expect(JSON.stringify(await audit('staff.pin_reset'))).not.toContain('8642');
    throttle.clear(`${T}:${C.id}`);
  });

  it('weak PIN resets are refused and change nothing', async () => {
    expect((await call('POST', `/staff/${C2.id}/pin`, M, { pin: '1111' })).statusCode).toBe(422);
    expect((await login(T, C2.id, '2468')).statusCode).toBe(200);
  });

  it('an owner can reset their own PIN', async () => {
    expect((await call('POST', `/staff/${O.id}/pin`, O, { pin: '7531' })).statusCode).toBe(200);
    expect((await login(T, O.id, '7531')).statusCode).toBe(200);
  });
});

describe('stores are separate', () => {
  it('an owner cannot see or change another store\'s staff', async () => {
    const mine = (await call('GET', '/staff', O)).json().staff.map((s: any) => s.id);
    expect(mine).not.toContain(O2.id);
    expect((await call('PATCH', `/staff/${O2.id}`, O, { active: false })).statusCode).toBe(404);
    expect((await call('POST', `/staff/${O2.id}/pin`, O, { pin: '8642' })).statusCode).toBe(404);
    expect((await pool.query(`SELECT active FROM users WHERE id = $1`, [O2.id])).rows[0].active).toBe(true);
  });

  it('the same name may exist in two stores', async () => {
    expect((await call('POST', '/staff', O2, { name: 'Cathy Cashier', role: 'cashier', pin: '2468' }, T2)).statusCode).toBe(201);
  });
});
