import type { Pool } from 'pg';
import { z } from 'zod';
import { hashPin } from './auth.js';
import { SaleError } from './sales.js';
import { weakPin } from './staff.js';

// Operator tools (used by scripts/, run by the person who sells the POS, never exposed over the web).
// createStore sets up everything a new business needs in ONE transaction: nothing is left half-made.

const TIN = /^[0-9][0-9 -]{7,19}$/;
const opt = z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().trim().max(60).optional());

export const NewStore = z.object({
  registeredName: z.string().trim().min(1, 'Registered name is required').max(120),
  tradeName: opt,
  tin: z.string().trim().max(20).default(''),
  address: z.string().trim().min(1, 'Address is required').max(200),
  vatRegistered: z.boolean().default(false),
  mode: z.enum(['bir', 'basic']),
  ownerName: z.string().trim().min(1, 'Owner name is required').max(60),
  ownerPin: z.string().regex(/^\d{4,8}$/, 'The owner PIN must be 4 to 8 digits'),
  branchName: z.string().trim().min(1).max(60).default('Main'),
  terminalName: z.string().trim().min(1).max(60).default('Counter 1'),
  machineId: opt, serialNo: opt, permitNo: opt,
}).strict();
export type NewStore = z.input<typeof NewStore>;

export async function createStore(pool: Pool, raw: NewStore) {
  const s = NewStore.parse(raw);
  if (s.mode === 'bir' && !TIN.test(s.tin)) throw new SaleError("BIR mode needs the store's TIN (for example 123-456-789-000)");
  if (s.tin && !TIN.test(s.tin)) throw new SaleError('That TIN does not look right. Use digits, for example 123-456-789-000');
  if (weakPin(s.ownerPin)) throw new SaleError('That PIN is too easy to guess (like 1111 or 1234). Choose another.');
  const notes: string[] = [];
  if (s.mode === 'basic' && s.vatRegistered) notes.push('VAT is only applied in BIR mode. This store is in Basic mode, so no VAT will be computed.');
  if (s.mode === 'bir') notes.push('BIR mode: the invoice numbers, machine/permit details and receipt wording still need your accountant or the BIR to confirm before real use.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // serialise onboarding so two runs cannot both pass the duplicate check
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('onboard-store'))`);
    const dup = await client.query(`SELECT 1 FROM tenants WHERE lower(registered_name) = lower($1)`, [s.registeredName]);
    if (dup.rowCount) throw new SaleError(`A store named "${s.registeredName}" already exists. Names must be unique (the set-mode script finds stores by name).`);
    const t = (await client.query(
      `INSERT INTO tenants (registered_name, trade_name, tin, vat_registered, compliance_mode, address)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [s.registeredName, s.tradeName ?? null, s.tin, s.vatRegistered, s.mode, s.address])).rows[0].id as string;
    const b = (await client.query(`INSERT INTO branches (tenant_id, name, address) VALUES ($1,$2,$3) RETURNING id`, [t, s.branchName, s.address])).rows[0].id as string;
    const term = (await client.query(
      `INSERT INTO terminals (tenant_id, branch_id, name, machine_id, serial_no, permit_no) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [t, b, s.terminalName, s.machineId ?? null, s.serialNo ?? null, s.permitNo ?? null])).rows[0].id as string;
    const o = (await client.query(
      `INSERT INTO users (tenant_id, name, role, pin_hash) VALUES ($1,$2,'owner',$3) RETURNING id`, [t, s.ownerName, hashPin(s.ownerPin)])).rows[0].id as string;
    await client.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,NULL,'tenant.created',$2)`,
      [t, JSON.stringify({ registeredName: s.registeredName, mode: s.mode, vatRegistered: s.vatRegistered, ownerName: s.ownerName })]); // never the PIN
    await client.query('COMMIT');
    return { tenantId: t, branchId: b, terminalId: term, ownerId: o, loginPath: `/login?tenantId=${t}`, notes };
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function findStore(pool: Pool, ref: string) {
  const r = UUID.test(ref)
    ? await pool.query(`SELECT id, registered_name FROM tenants WHERE id = $1`, [ref])
    : await pool.query(`SELECT id, registered_name FROM tenants WHERE lower(registered_name) = lower($1)`, [ref]);
  if (r.rowCount !== 1) throw new SaleError(r.rowCount ? `More than one store matches "${ref}". Use the store ID instead.` : `No store found for "${ref}". Run list-stores to see them.`);
  return r.rows[0] as { id: string; registered_name: string };
}

// Reset one person's PIN in one named store (set-pin.ts cannot do this when two stores both have an "Owner").
export async function setUserPin(pool: Pool, storeRef: string, userName: string, pin: string) {
  if (!/^\d{4,8}$/.test(pin)) throw new SaleError('The PIN must be 4 to 8 digits');
  if (weakPin(pin)) throw new SaleError('That PIN is too easy to guess (like 1111 or 1234). Choose another.');
  const store = await findStore(pool, storeRef);
  const u = await pool.query(`SELECT id, name, active FROM users WHERE tenant_id = $1 AND lower(name) = lower($2) ORDER BY active DESC`, [store.id, userName]);
  const active = u.rows.filter((x) => x.active);
  if (!active.length) throw new SaleError(u.rowCount ? `"${userName}" is deactivated in ${store.registered_name}. Reactivate them in the Staff screen first.` : `No user named "${userName}" in ${store.registered_name}.`);
  if (active.length > 1) throw new SaleError(`More than one active user is named "${userName}" in ${store.registered_name}.`);
  await pool.query(`UPDATE users SET pin_hash = $1 WHERE id = $2`, [hashPin(pin), active[0].id]);
  await pool.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,NULL,'staff.pin_reset_by_operator',$2)`,
    [store.id, JSON.stringify({ staffId: active[0].id, name: active[0].name })]);
  return { store: store.registered_name, name: active[0].name as string };
}

export async function listStores(pool: Pool) {
  const r = await pool.query(
    `SELECT t.id, t.registered_name, t.compliance_mode, t.vat_registered, t.created_at,
            (SELECT count(*) FROM users u WHERE u.tenant_id = t.id AND u.active) AS staff,
            (SELECT string_agg(u.name, ', ' ORDER BY u.name) FROM users u WHERE u.tenant_id = t.id AND u.active AND u.role = 'owner') AS owners,
            (SELECT count(*) FROM products p WHERE p.tenant_id = t.id AND p.active) AS products,
            (SELECT count(*) FROM sales s WHERE s.tenant_id = t.id) AS sales,
            (SELECT max(s.created_at) FROM sales s WHERE s.tenant_id = t.id) AS last_sale
     FROM tenants t ORDER BY t.created_at`);
  return r.rows.map((x) => ({ id: x.id as string, name: x.registered_name as string, mode: x.compliance_mode as string, vat: x.vat_registered as boolean,
    owners: (x.owners ?? '') as string, staff: Number(x.staff), products: Number(x.products), sales: Number(x.sales), lastSale: x.last_sale as Date | null }));
}
