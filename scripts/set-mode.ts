// Usage: npx tsx scripts/set-mode.ts "Demo Grocery Inc." basic|bir
import { pool } from '../src/db.js';

const [name, mode] = process.argv.slice(2);
if (!name || !['basic', 'bir'].includes(mode ?? '')) {
  console.error('Usage: npx tsx scripts/set-mode.ts "<registered name>" basic|bir');
  process.exit(1);
}
const found = await pool.query(`SELECT id, compliance_mode FROM tenants WHERE registered_name = $1`, [name]);
if (found.rowCount !== 1) { console.error(found.rowCount === 0 ? `No store named "${name}"` : `More than one store named "${name}"`); process.exit(1); }
const t = found.rows[0];
await pool.query(`UPDATE tenants SET compliance_mode = $1 WHERE id = $2`, [mode, t.id]);
await pool.query(`INSERT INTO audit_log (tenant_id, action, detail) VALUES ($1,'tenant.mode_change',$2)`,
  [t.id, JSON.stringify({ from: t.compliance_mode, to: mode })]);
console.log(`${name}: ${t.compliance_mode} -> ${mode}`);
if (mode === 'bir') console.log('Reminder: BIR invoices need their own registered series and permit. Do not reuse a terminal that issued basic slips; set up a new terminal for the BIR series.');
await pool.end();
