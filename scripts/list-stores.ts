// Shows every store on this system, with its ID and login link. Usage: npm run list-stores
import { pool } from '../src/db.js';
import { listStores } from '../src/onboard.js';

const base = process.env.POS_URL ?? 'http://localhost:3000';
const rows = await listStores(pool);
if (!rows.length) console.log('No stores yet. Create one with: npm run new-store -- --help');
for (const s of rows) {
  console.log(`${s.name}   [${s.mode.toUpperCase()}${s.vat ? ', VAT' : ''}]`);
  console.log(`  ID: ${s.id}`);
  console.log(`  Login: ${base}/login?tenantId=${s.id}`);
  console.log(`  Owner(s): ${s.owners || '(none)'} | active staff: ${s.staff} | products: ${s.products} | sales: ${s.sales}${s.lastSale ? ' | last sale: ' + s.lastSale.toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) : ''}\n`);
}
await pool.end();
