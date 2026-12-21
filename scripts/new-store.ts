// Creates a new business: the store, its first branch and terminal, and its Owner login. See STORE-SETUP-MANUAL.md.
//
//   npm run new-store -- --name "Aling Nena Store" --tin 123-456-789-000 --address "Poblacion, Davao City" \
//        --mode basic --owner "Nena" --pin 4821
//
// Add --vat if the store is VAT-registered. Add --dry-run to check everything without creating anything.
import { parseArgs } from 'node:util';
import { pool } from '../src/db.js';
import { createStore, NewStore } from '../src/onboard.js';
import { SaleError } from '../src/sales.js';
import { ZodError } from 'zod';

const USAGE = `Usage: npm run new-store -- --name "<registered name>" --address "<address>" --mode basic|bir --owner "<owner name>" --pin <4-8 digits>
       [--tin 123-456-789-000] [--vat] [--trade "<trade name>"] [--branch Main] [--terminal "Counter 1"]
       [--machine-id X] [--serial X] [--permit X] [--dry-run]`;
const { values: v } = parseArgs({ options: {
  name: { type: 'string' }, trade: { type: 'string' }, tin: { type: 'string' }, address: { type: 'string' }, mode: { type: 'string' },
  vat: { type: 'boolean' }, owner: { type: 'string' }, pin: { type: 'string' }, branch: { type: 'string' }, terminal: { type: 'string' },
  'machine-id': { type: 'string' }, serial: { type: 'string' }, permit: { type: 'string' }, 'dry-run': { type: 'boolean' },
} });
const input = { registeredName: v.name ?? '', tradeName: v.trade, tin: v.tin ?? '', address: v.address ?? '', vatRegistered: !!v.vat, mode: v.mode as 'bir' | 'basic',
  ownerName: v.owner ?? '', ownerPin: v.pin ?? '', branchName: v.branch, terminalName: v.terminal, machineId: v['machine-id'], serialNo: v.serial, permitNo: v.permit };
const clean = Object.fromEntries(Object.entries(input).filter(([, x]) => x !== undefined)) as any;

try {
  if (!v.name || !v.address || !v.mode || !v.owner || !v.pin) { console.error(USAGE); process.exit(1); }
  if (v['dry-run']) {
    NewStore.parse(clean);
    console.log('Dry run: the details look valid. Nothing was created. (Duplicate names and weak PINs are checked when you run it for real.)');
  } else {
    const r = await createStore(pool, clean);
    const base = process.env.POS_URL ?? 'http://localhost:3000';
    console.log(`\nStore created: ${v.name}\n`);
    console.log(`  Store ID : ${r.tenantId}`);
    console.log(`  Login    : ${base}${r.loginPath}`);
    console.log(`  Owner    : ${v.owner}   (PIN: the one you just typed; tell the owner to change it in Staff)\n`);
    r.notes.forEach((n) => console.log('  Note: ' + n));
    console.log('\nNext: give the owner the login link, then follow STORE-SETUP-MANUAL.md, section "First day for the owner".');
  }
} catch (e) {
  if (e instanceof SaleError) console.error('Not created: ' + e.message);
  else if (e instanceof ZodError) console.error('Not created:\n' + e.issues.map((i) => `  - ${i.path.join('.') || 'input'}: ${i.message}`).join('\n') + '\n\n' + USAGE);
  else throw e;
  process.exitCode = 1;
} finally { await pool.end(); }
