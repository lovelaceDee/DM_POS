import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { PUBLIC, MANAGER_UP } from './auth.js';
import { SaleError } from './sales.js';

// Owner-only settings: the store's identity, BIR / Basic mode, VAT, and each terminal's BIR numbers.
// Changes affect NEW sales only. Every change is written to the audit log with before/after values.

const TIN = /^[0-9][0-9 -]{7,19}$/;
const blank = (max: number) => z.string().trim().max(max).transform((s) => (s === '' ? null : s)).nullable();

const storeBody = z.object({
  registeredName: z.string().trim().min(1, 'Registered name cannot be empty').max(200),
  tradeName: blank(200),
  tin: z.string().trim().max(20),
  address: z.string().trim().min(1, 'Address cannot be empty').max(300),
  complianceMode: z.enum(['bir', 'basic']),
  vatRegistered: z.boolean(),
}).partial().strict();

const terminalBody = z.object({
  name: z.string().trim().min(1, 'Terminal name cannot be empty').max(80),
  machineId: blank(60), serialNo: blank(60), permitNo: blank(60),
}).partial().strict();

const STORE_COLS = { registeredName: 'registered_name', tradeName: 'trade_name', tin: 'tin', address: 'address',
  complianceMode: 'compliance_mode', vatRegistered: 'vat_registered' } as const;
const TERM_COLS = { name: 'name', machineId: 'machine_id', serialNo: 'serial_no', permitNo: 'permit_no' } as const;

const SELECT_STORE = `SELECT registered_name "registeredName", trade_name "tradeName", tin, address,
  compliance_mode "complianceMode", vat_registered "vatRegistered" FROM tenants WHERE id = $1`;
const SELECT_TERMS = `SELECT id, name, machine_id "machineId", serial_no "serialNo", permit_no "permitNo"
  FROM terminals WHERE tenant_id = $1 ORDER BY created_at, name`;

function ownerOnly(req: FastifyRequest, reply: FastifyReply) {
  if (req.session?.role !== 'owner') { reply.code(403).send({ error: 'Only the store owner can change these settings' }); return false; }
  return true;
}

// Returns only the fields whose value really changed, as { field: [before, after] }.
function diff(before: Record<string, unknown>, patch: Record<string, unknown>) {
  const out: Record<string, [unknown, unknown]> = {};
  for (const [k, v] of Object.entries(patch)) if (v !== undefined && before[k] !== v) out[k] = [before[k], v];
  return out;
}

async function apply(pool: Pool, table: 'tenants' | 'terminals', cols: Record<string, string>, id: string, tenantId: string,
  changes: Record<string, [unknown, unknown]>, userId: string, action: string, extra: object = {}) {
  const keys = Object.keys(changes);
  if (!keys.length) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sets = keys.map((k, i) => `${cols[k]} = $${i + 3}`).join(', ');
    const where = table === 'tenants' ? 'id = $1 AND id = $2' : 'id = $1 AND tenant_id = $2';
    await client.query(`UPDATE ${table} SET ${sets} WHERE ${where}`, [id, tenantId, ...keys.map((k) => changes[k][1])]);
    await client.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,$3,$4)`,
      [tenantId, userId, action, JSON.stringify({ ...extra, changes })]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

export function registerAdmin(app: FastifyInstance, pool: Pool) {
  PUBLIC.add('GET /admin'); // the page itself; the data behind it is owner-only
  for (const k of ['GET /admin/store', 'PATCH /admin/store', 'PATCH /admin/terminals/:id']) MANAGER_UP.add(k);

  app.get('/admin', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/admin.html', import.meta.url), 'utf8')));

  app.get('/admin/store', async (req, reply) => {
    if (!ownerOnly(req, reply)) return;
    const t = req.session!.tenantId;
    return { store: (await pool.query(SELECT_STORE, [t])).rows[0], terminals: (await pool.query(SELECT_TERMS, [t])).rows };
  });

  app.patch('/admin/store', async (req, reply) => {
    if (!ownerOnly(req, reply)) return;
    const s = req.session!;
    const patch = storeBody.parse(req.body ?? {});
    const before = (await pool.query(SELECT_STORE, [s.tenantId])).rows[0];
    const after = { ...before, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    if (after.complianceMode === 'bir' && !TIN.test(after.tin ?? ''))
      throw new SaleError('BIR mode needs the store\'s TIN (for example 123-456-789-000)');
    await apply(pool, 'tenants', STORE_COLS, s.tenantId, s.tenantId, diff(before, patch), s.userId, 'admin.store_updated');
    return { store: (await pool.query(SELECT_STORE, [s.tenantId])).rows[0] };
  });

  app.patch('/admin/terminals/:id', async (req, reply) => {
    if (!ownerOnly(req, reply)) return;
    const s = req.session!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const patch = terminalBody.parse(req.body ?? {});
    const before = (await pool.query(`SELECT id, name, machine_id "machineId", serial_no "serialNo", permit_no "permitNo"
      FROM terminals WHERE id = $1 AND tenant_id = $2`, [id, s.tenantId])).rows[0];
    if (!before) return reply.code(404).send({ error: 'Terminal not found' });
    await apply(pool, 'terminals', TERM_COLS, id, s.tenantId, diff(before, patch), s.userId, 'admin.terminal_updated', { terminalId: id });
    return { terminals: (await pool.query(SELECT_TERMS, [s.tenantId])).rows };
  });
}
