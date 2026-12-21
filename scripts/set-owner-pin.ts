// Resets one person's PIN in one store (use this when an owner forgot their PIN).
// Usage: npm run set-owner-pin -- "<store name or store ID>" "<person's name>" <new PIN>
import { pool } from '../src/db.js';
import { setUserPin } from '../src/onboard.js';
import { SaleError } from '../src/sales.js';

const [store, name, pin] = process.argv.slice(2);
try {
  if (!store || !name || !pin) { console.error('Usage: npm run set-owner-pin -- "<store name or ID>" "<person name>" <new PIN, 4-8 digits>'); process.exit(1); }
  const r = await setUserPin(pool, store, name, pin);
  console.log(`PIN changed for ${r.name} at ${r.store}.`);
  console.log('If they were locked out after wrong PINs, restart the POS server (or wait 5 minutes) to clear the lock.');
} catch (e) {
  if (e instanceof SaleError) { console.error('Not changed: ' + e.message); process.exitCode = 1; } else throw e;
} finally { await pool.end(); }
