import Fastify from 'fastify';
import { readFile } from 'node:fs/promises';
import { z, ZodError } from 'zod';
import { pool } from './db.js';
import { SaleInput, SaleError, createSale, checkQty } from './sales.js';
import { registerReceipt } from "./receipt.js";
import { registerVoids } from "./voids.js";
import { registerReports } from "./reports.js";
import { registerAuth } from "./auth.js";
import { computeSale, type CartLine, type VatType } from './tax.js';
import { applyTaxMode, loadTenantTax } from './mode.js';
import { registerProducts } from './products.js';
import { registerImport } from './import.js';
import { registerRangeReport } from './rangereport.js';
import { registerAdmin } from './admin.js';
import { registerStaff } from './staff.js';
import { registerRefunds } from './refunds.js';
import { registerDayClose } from './dayclose.js';
import { registerHealth } from './health.js';

const app = Fastify({ logger: true });
registerAuth(app, pool);

const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version as string;
registerHealth(app, pool, { version, backupDir: process.env.BACKUP_DIR });

// Cashier screen (dev). Read on every request so edits show up on refresh.
app.get('/', async (_req, reply) => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  return reply.type('text/html').send(html);
});

// TODO: authentication. For now tenant/terminal/cashier come from the request.
app.get('/products', async (req) => {
  const { tenantId } = z.object({ tenantId: z.string().uuid() }).parse(req.query);
  const r = await pool.query(
    `SELECT id, name, barcode, price_centavos, vat_type, unit, is_weighed FROM products
     WHERE tenant_id = $1 AND active ORDER BY name`, [tenantId]);
  return r.rows.map((p) => ({ ...p, price_centavos: Number(p.price_centavos) }));
});

// Live totals for the cart. Uses the same engine and database prices as /sales.
const QuoteInput = z.object({
  tenantId: z.string().uuid(),
  items: z.array(z.object({ productId: z.string().uuid(), qty: z.number().positive() })).min(1),
  seniorPwd: z.boolean().optional(),
});
app.post('/quote', async (req) => {
  const input = QuoteInput.parse(req.body);
  const ids = [...new Set(input.items.map((i) => i.productId))];
  const r = await pool.query(
    `SELECT id, name, price_centavos, vat_type, unit, is_weighed FROM products
     WHERE tenant_id = $1 AND active AND id = ANY($2)`, [input.tenantId, ids]);
  const byId = new Map(r.rows.map((p) => [p.id, p]));
  const tax = await loadTenantTax(pool, input.tenantId);
  const lines: CartLine[] = input.items.map((i) => {
    const p = byId.get(i.productId);
    if (!p) throw new SaleError(`Unknown product ${i.productId}`);
    checkQty(p.name, i.qty, p.is_weighed, p.unit);
    return { name: p.name, qty: i.qty, unitPriceCentavos: Number(p.price_centavos),
             vatType: applyTaxMode(p.vat_type as VatType, tax.taxable), seniorPwdEligible: true };
  });
  return { ...computeSale(lines, { seniorPwd: !!input.seniorPwd }), mode: tax.mode, vat: tax.taxable };
});

app.post('/sales', async (req) => createSale(pool, SaleInput.parse(req.body)));

registerReceipt(app, pool);
registerVoids(app, pool);
registerReports(app, pool);
registerProducts(app, pool);
registerImport(app, pool);
registerRangeReport(app, pool);
registerAdmin(app, pool);
registerStaff(app, pool);
registerRefunds(app, pool);
registerDayClose(app, pool);

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid request', issues: err.issues });
  if (err instanceof SaleError) return reply.code(422).send({ error: err.message });
  app.log.error(err);
  return reply.code(500).send({ error: 'Server error' });
});

// HOST defaults to this machine only. Set HOST=0.0.0.0 to let other devices on the store network connect.
app.listen({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? '127.0.0.1' });
