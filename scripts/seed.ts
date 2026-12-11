// Creates a demo store with a few products and starting stock. Prints the IDs.
import { pool } from '../src/db.js';

const t = (await pool.query(
  `INSERT INTO tenants (registered_name, tin, vat_registered, address)
   VALUES ('Demo Grocery Inc.', '000-000-000-000', true, 'Davao City') RETURNING id`)).rows[0].id;
const b = (await pool.query(
  `INSERT INTO branches (tenant_id, name, address) VALUES ($1,'Main','Davao City') RETURNING id`, [t])).rows[0].id;
const term = (await pool.query(
  `INSERT INTO terminals (tenant_id, branch_id, name) VALUES ($1,$2,'Counter 1') RETURNING id`, [t, b])).rows[0].id;
const u = (await pool.query(
  `INSERT INTO users (tenant_id, name, role, pin_hash) VALUES ($1,'Demo Cashier','cashier','x') RETURNING id`, [t])).rows[0].id;

const products = [
  ['Bread loaf', '4800001', 11200, 'vatable'],
  ['Rice 1kg', '4800002', 5600, 'vat_exempt'],
  ['Soda 1.5L', '4800003', 8500, 'vatable'],
];
const ids: Record<string, string> = {};
for (const [name, barcode, price, vat] of products) {
  const id = (await pool.query(
    `INSERT INTO products (tenant_id, name, barcode, price_centavos, vat_type)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`, [t, name, barcode, price, vat])).rows[0].id;
  ids[name as string] = id;
  await pool.query(
    `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change, reason)
     VALUES ($1,$2,$3,100,'receive')`, [t, b, id]);
}
console.log(JSON.stringify({ tenantId: t, terminalId: term, cashierId: u, products: ids }, null, 2));
await pool.end();
