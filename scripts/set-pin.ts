// Usage: npx tsx scripts/set-pin.ts "Demo Manager" 1234
import { pool } from '../src/db.js';
import { hashPin } from '../src/auth.js';

const [name, pin] = process.argv.slice(2);
if (!name || !/^\d{4,8}$/.test(pin ?? '')) {
  console.error('Usage: npx tsx scripts/set-pin.ts "<user name>" <4-8 digit PIN>');
  process.exit(1);
}
const found = await pool.query(`SELECT id FROM users WHERE name = $1`, [name]);
if (found.rowCount === 0) { console.error(`No user named "${name}"`); process.exit(1); }
if (found.rowCount! > 1) { console.error(`More than one user named "${name}". Rename one first.`); process.exit(1); }
await pool.query(`UPDATE users SET pin_hash = $1 WHERE id = $2`, [hashPin(pin), found.rows[0].id]);
console.log(`PIN set for ${name}`);
await pool.end();
