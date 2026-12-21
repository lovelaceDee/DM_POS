import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { PUBLIC, MANAGER_UP, hashPin, throttle, type Role } from './auth.js';
import { SaleError } from './sales.js';

// Staff management. Owners manage everyone; managers manage cashiers only.
// Nobody can change their own role or deactivate themselves, and a store always keeps one active owner.
// Deactivating takes effect immediately (the login check in auth.ts looks at the database on every request).
// PINs are never logged or returned.

const canManage = (actor: Role, target: Role) => actor === 'owner' || (actor === 'manager' && target === 'cashier');

export function weakPin(pin: string): boolean {
  if (/^(\d)\1+$/.test(pin)) return true;                       // 1111, 000000
  const digits = [...pin].map(Number);
  const step = digits[1] - digits[0];
  return Math.abs(step) === 1 && digits.every((d, i) => i === 0 || d - digits[i - 1] === step); // 1234, 8765
}
const pinSchema = z.string().regex(/^\d{4,8}$/, 'PIN must be 4 to 8 digits');
const nameSchema = z.string().trim().min(1, 'Name cannot be empty').max(60);
const roleSchema = z.enum(['owner', 'manager', 'cashier']);

const createBody = z.object({ name: nameSchema, role: roleSchema, pin: pinSchema }).strict();
const patchBody = z.object({ name: nameSchema, role: roleSchema, active: z.boolean() }).partial().strict();
const pinBody = z.object({ pin: pinSchema }).strict();

async function audit(c: PoolClient | Pool, tenantId: string, userId: string, action: string, detail: object) {
  await c.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,$3,$4)`, [tenantId, userId, action, JSON.stringify(detail)]);
}
const deny = (reply: FastifyReply, msg: string) => reply.code(403).send({ error: msg });

async function tx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

async function nameTaken(c: PoolClient | Pool, tenantId: string, name: string, exceptId?: string) {
  return (await c.query(`SELECT 1 FROM users WHERE tenant_id = $1 AND lower(name) = lower($2) AND active AND ($3::uuid IS NULL OR id <> $3)`,
    [tenantId, name, exceptId ?? null])).rowCount! > 0;
}

export function registerStaff(app: FastifyInstance, pool: Pool) {
  PUBLIC.add('GET /team'); // the page itself; the data behind it needs a manager or owner
  for (const k of ['GET /staff', 'POST /staff', 'PATCH /staff/:id', 'POST /staff/:id/pin']) MANAGER_UP.add(k);

  app.get('/team', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/team.html', import.meta.url), 'utf8')));

  app.get('/staff', async (req) => {
    const s = req.session!;
    const rows = (await pool.query(`SELECT id, name, role, active FROM users WHERE tenant_id = $1
      ORDER BY active DESC, CASE role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 ELSE 2 END, lower(name)`, [s.tenantId])).rows;
    return { me: s.userId, myRole: s.role, staff: rows.map((r) => ({ ...r, canManage: r.id !== s.userId && canManage(s.role, r.role) })) };
  });

  app.post('/staff', async (req, reply) => {
    const s = req.session!;
    const b = createBody.parse(req.body);
    if (!canManage(s.role, b.role)) return deny(reply, s.role === 'manager' ? 'Managers can only add cashiers' : 'Not allowed');
    if (weakPin(b.pin)) throw new SaleError('That PIN is too easy to guess (like 1111 or 1234). Choose another.');
    if (await nameTaken(pool, s.tenantId, b.name)) throw new SaleError(`There is already an active staff member named "${b.name}". Use a different name.`);
    const id = await tx(pool, async (c) => {
      const r = await c.query(`INSERT INTO users (tenant_id, name, role, pin_hash) VALUES ($1,$2,$3,$4) RETURNING id`, [s.tenantId, b.name, b.role, hashPin(b.pin)]);
      await audit(c, s.tenantId, s.userId, 'staff.created', { staffId: r.rows[0].id, name: b.name, role: b.role });
      return r.rows[0].id as string;
    });
    return reply.code(201).send({ id });
  });

  app.patch('/staff/:id', async (req, reply) => {
    const s = req.session!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const patch = patchBody.parse(req.body ?? {});
    return tx(pool, async (c) => {
      // Lock this store's owners so two people cannot remove the last two owners at the same time.
      await c.query(`SELECT 1 FROM users WHERE tenant_id = $1 AND role = 'owner' AND active FOR UPDATE`, [s.tenantId]);
      const t = (await c.query(`SELECT id, name, role, active FROM users WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [id, s.tenantId])).rows[0];
      if (!t) return reply.code(404).send({ error: 'Staff member not found' });
      if (!canManage(s.role, t.role)) return deny(reply, 'You cannot change this person');
      if (id === s.userId && (patch.role !== undefined && patch.role !== t.role || patch.active === false))
        throw new SaleError('You cannot change your own role or deactivate yourself');
      if (patch.role !== undefined && patch.role !== t.role && s.role !== 'owner')
        return deny(reply, 'Only the owner can change roles');

      const next = { name: patch.name ?? t.name, role: patch.role ?? t.role, active: patch.active ?? t.active };
      const leavingOwner = t.role === 'owner' && t.active && (next.role !== 'owner' || !next.active);
      if (leavingOwner) {
        const owners = (await c.query(`SELECT count(*)::int n FROM users WHERE tenant_id = $1 AND role = 'owner' AND active`, [s.tenantId])).rows[0].n;
        if (owners <= 1) throw new SaleError('The store needs at least one active owner');
      }
      if (next.active && (next.name !== t.name || !t.active) && await nameTaken(c, s.tenantId, next.name, id))
        throw new SaleError(`There is already an active staff member named "${next.name}". Use a different name.`);

      const changes: Record<string, [unknown, unknown]> = {};
      for (const k of ['name', 'role', 'active'] as const) if (next[k] !== t[k]) changes[k] = [t[k], next[k]];
      if (Object.keys(changes).length) {
        await c.query(`UPDATE users SET name = $3, role = $4, active = $5 WHERE id = $1 AND tenant_id = $2`, [id, s.tenantId, next.name, next.role, next.active]);
        await audit(c, s.tenantId, s.userId, 'staff.updated', { staffId: id, changes });
      }
      return { ok: true };
    });
  });

  app.post('/staff/:id/pin', async (req, reply) => {
    const s = req.session!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { pin } = pinBody.parse(req.body);
    const t = (await pool.query(`SELECT id, role FROM users WHERE id = $1 AND tenant_id = $2`, [id, s.tenantId])).rows[0];
    if (!t) return reply.code(404).send({ error: 'Staff member not found' });
    if (!(canManage(s.role, t.role) || (id === s.userId && s.role === 'owner'))) return deny(reply, 'You cannot change this person\'s PIN');
    if (weakPin(pin)) throw new SaleError('That PIN is too easy to guess (like 1111 or 1234). Choose another.');
    await tx(pool, async (c) => {
      await c.query(`UPDATE users SET pin_hash = $3 WHERE id = $1 AND tenant_id = $2`, [id, s.tenantId, hashPin(pin)]);
      await audit(c, s.tenantId, s.userId, 'staff.pin_reset', { staffId: id });
    });
    throttle.clear(`${s.tenantId}:${id}`); // a locked-out person can try again straight away
    return { ok: true };
  });
}
