import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { PUBLIC, MANAGER_UP } from './auth.js';
import { SaleError, checkQty } from './sales.js';
import { computeSale, type VatType } from './tax.js';

// Refunds and returns. DRAFT: the refund slip layout and wording must be confirmed with a BIR-savvy accountant.
// Like voids, a refund never edits the original sale: it adds its own numbered record, takes back only the VAT and
// Senior/PWD discount that belong to the returned items, and optionally puts the goods back into stock.

type Parts = { vatable: number; vat: number; exempt: number; zero: number; discount: number };
const ZERO: Parts = { vatable: 0, vat: 0, exempt: 0, zero: 0, discount: 0 };
const KEYS = Object.keys(ZERO) as (keyof Parts)[];
const total = (p: Parts) => p.vatable + p.vat + p.exempt + p.zero - p.discount;
const sub = (a: Parts, b: Parts): Parts => Object.fromEntries(KEYS.map((k) => [k, Math.max(0, a[k] - b[k])])) as Parts;
const add = (a: Parts, b: Parts): Parts => Object.fromEntries(KEYS.map((k) => [k, a[k] + b[k]])) as Parts;
const least = (a: Parts, b: Parts): Parts => Object.fromEntries(KEYS.map((k) => [k, Math.min(a[k], b[k])])) as Parts;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

// What one sale line contributed (same engine as the sale itself, so the numbers always agree).
function breakdown(qty: number, price: number, vatType: VatType, senior: boolean): Parts {
  const t = computeSale([{ name: 'x', qty, unitPriceCentavos: price, vatType, seniorPwdEligible: true }], { seniorPwd: senior });
  return { vatable: t.vatableSales, vat: t.vatAmount, exempt: t.vatExemptSales, zero: t.zeroRatedSales, discount: t.discountTotal };
}

export const RefundInput = z.object({
  tenantId: z.string().uuid(),
  saleId: z.string().uuid(),
  approvedBy: z.string().uuid(),                       // must be a manager or owner
  reason: z.string().trim().min(3, 'Please give a reason').max(300),
  method: z.enum(['cash', 'card', 'gcash', 'maya', 'other']),
  items: z.array(z.object({ saleItemId: z.string().uuid(), qty: z.number().positive(), restock: z.boolean() })).min(1).max(200),
});
export type RefundInput = z.infer<typeof RefundInput>;

async function loadLines(c: PoolClient | Pool, saleId: string) {
  const lines = (await c.query(
    `SELECT si.id, si.product_id, si.name_snapshot AS name, si.qty, si.unit_price_centavos AS price, si.vat_type, p.unit, p.is_weighed
     FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id = $1 ORDER BY si.id`, [saleId])).rows;
  const done = (await c.query(
    `SELECT ri.sale_item_id, ri.qty, ri.vatable_sales_centavos v, ri.vat_amount_centavos vat, ri.vat_exempt_sales_centavos e,
            ri.zero_rated_sales_centavos z, ri.discount_total_centavos d
     FROM refund_items ri JOIN refunds r ON r.id = ri.refund_id WHERE r.sale_id = $1`, [saleId])).rows;
  const senior = (await c.query(`SELECT 1 FROM sale_discounts WHERE sale_id = $1`, [saleId])).rowCount! > 0;
  return lines.map((l: any) => {
    const mine = done.filter((d: any) => d.sale_item_id === l.id);
    const refundedQty = round3(mine.reduce((s: number, d: any) => s + Number(d.qty), 0));
    const refunded: Parts = mine.reduce((p: Parts, d: any) =>
      add(p, { vatable: Number(d.v), vat: Number(d.vat), exempt: Number(d.e), zero: Number(d.z), discount: Number(d.d) }), ZERO);
    const sold = Number(l.qty), price = Number(l.price);
    const orig = breakdown(sold, price, l.vat_type, senior);
    return { ...l, sold, price, refundedQty, remainingQty: round3(sold - refundedQty), paid: total(orig), left: sub(orig, refunded), senior };
  });
}

export async function refundSale(pool: Pool, rawInput: RefundInput, opts: { dryRun?: boolean } = {}) {
  const input = RefundInput.parse(rawInput); // the rules live here, not only at the web route
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the sale so two refunds (or a refund and a void) cannot run at the same moment.
    const sale = (await client.query(
      `SELECT id, branch_id, terminal_id, status, invoice_no FROM sales WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [input.saleId, input.tenantId])).rows[0];
    if (!sale) throw new SaleError('Unknown sale');
    if (sale.status === 'voided') throw new SaleError('This sale was voided, so there is nothing to refund');
    const approver = (await client.query(`SELECT role FROM users WHERE id = $1 AND tenant_id = $2 AND active`, [input.approvedBy, input.tenantId])).rows[0];
    if (!approver || !['manager', 'owner'].includes(approver.role)) throw new SaleError('A refund must be approved by a manager or owner');

    const lines = await loadLines(client, input.saleId);
    const byId = new Map<string, any>(lines.map((l: any) => [l.id, l]));
    const seen = new Set<string>();
    const picked: { line: any; qty: number; restock: boolean; parts: Parts }[] = [];
    for (const it of input.items) {
      if (seen.has(it.saleItemId)) throw new SaleError('List each item only once');
      seen.add(it.saleItemId);
      const line = byId.get(it.saleItemId);
      if (!line) throw new SaleError('That item is not part of this sale');
      checkQty(line.name, it.qty, line.is_weighed, line.unit);
      if (line.remainingQty <= 0) throw new SaleError(`${line.name} has already been fully returned`);
      if (it.qty > line.remainingQty + 1e-9)
        throw new SaleError(`Only ${line.remainingQty} ${line.is_weighed ? line.unit : 'pc'} of ${line.name} can still be returned`);
      // Returning everything that is left takes exactly what is left, so the cents always add up.
      const parts = Math.abs(it.qty - line.remainingQty) < 1e-9
        ? line.left
        : least(breakdown(it.qty, line.price, line.vat_type, line.senior), line.left);
      picked.push({ line, qty: it.qty, restock: it.restock, parts });
    }
    const sum = picked.reduce((p, x) => add(p, x.parts), ZERO);
    const result = {
      total: total(sum), vatable: sum.vatable, vat: sum.vat, exempt: sum.exempt, zero: sum.zero, discount: sum.discount,
      lines: picked.map((x) => ({ saleItemId: x.line.id, name: x.line.name as string, qty: x.qty, amount: total(x.parts) })),
    };
    if (opts.dryRun) { await client.query('ROLLBACK'); return result; }

    const term = (await client.query(
      `UPDATE terminals SET last_refund_no = last_refund_no + 1 WHERE id = $1 AND tenant_id = $2 RETURNING last_refund_no`,
      [sale.terminal_id, input.tenantId])).rows[0];
    const refundNo = Number(term.last_refund_no);
    const refundId = (await client.query(
      `INSERT INTO refunds (tenant_id, branch_id, terminal_id, sale_id, refund_no, approved_by, reason, method,
         vatable_sales_centavos, vat_exempt_sales_centavos, zero_rated_sales_centavos, vat_amount_centavos, discount_total_centavos, total_centavos, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, clock_timestamp()) RETURNING id`,
      [input.tenantId, sale.branch_id, sale.terminal_id, input.saleId, refundNo, input.approvedBy, input.reason, input.method,
       sum.vatable, sum.exempt, sum.zero, sum.vat, sum.discount, total(sum)])).rows[0].id as string;

    for (const x of picked) {
      await client.query(
        `INSERT INTO refund_items (refund_id, sale_item_id, product_id, qty, restock, vatable_sales_centavos, vat_exempt_sales_centavos,
           zero_rated_sales_centavos, vat_amount_centavos, discount_total_centavos, total_centavos)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [refundId, x.line.id, x.line.product_id, x.qty, x.restock, x.parts.vatable, x.parts.exempt, x.parts.zero, x.parts.vat, x.parts.discount, total(x.parts)]);
      if (x.restock) {
        await client.query(
          `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change, reason, ref_id, created_by)
           VALUES ($1,$2,$3,$4,'refund',$5,$6)`,
          [input.tenantId, sale.branch_id, x.line.product_id, x.qty, refundId, input.approvedBy]);
      }
    }
    await client.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'sale.refund',$3)`,
      [input.tenantId, input.approvedBy, JSON.stringify({ refundId, refundNo, saleId: input.saleId, invoiceNo: Number(sale.invoice_no),
        total: total(sum), method: input.method, reason: input.reason,
        items: picked.map((x) => ({ saleItemId: x.line.id, qty: x.qty, restock: x.restock })) })]);
    await client.query('COMMIT');
    return { ...result, refundId, refundNo };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Find sales to refund: by invoice number (any terminal), or the 20 most recent.
export async function lookupSales(pool: Pool, tenantId: string, invoice?: number) {
  const sales = (await pool.query(
    `SELECT s.id, s.invoice_no, s.status, s.total_centavos, s.created_at, tm.name AS terminal
     FROM sales s JOIN terminals tm ON tm.id = s.terminal_id
     WHERE s.tenant_id = $1 AND ($2::bigint IS NULL OR s.invoice_no = $2)
     ORDER BY s.created_at DESC LIMIT $3`, [tenantId, invoice ?? null, invoice ? 10 : 20])).rows;
  const out = [];
  for (const s of sales) {
    const lines = await loadLines(pool, s.id);
    out.push({
      saleId: s.id, invoiceNo: Number(s.invoice_no), status: s.status as string, terminal: s.terminal as string,
      createdAt: s.created_at, totalCentavos: Number(s.total_centavos),
      items: lines.map((l: any) => ({
        saleItemId: l.id, name: l.name as string, unit: l.unit as string, isWeighed: !!l.is_weighed,
        qty: l.sold, unitPriceCentavos: l.price, refundedQty: l.refundedQty, remainingQty: l.remainingQty,
        paidCentavos: l.paid, refundableCentavos: total(l.left),
      })),
    });
  }
  return out;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const peso = (c: number | string) => '₱' + (Number(c) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function registerRefunds(app: FastifyInstance, pool: Pool) {
  PUBLIC.add('GET /refunds'); // the page itself; the data behind it needs a manager or owner
  for (const k of ['GET /refunds/lookup', 'POST /refunds/preview', 'POST /refunds', 'GET /refund/:id']) MANAGER_UP.add(k);

  app.get('/refunds', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/refunds.html', import.meta.url), 'utf8')));

  app.get('/refunds/lookup', async (req) => {
    const { invoice } = z.object({ invoice: z.string().regex(/^\d{1,12}$/, 'Invoice number must be digits').optional() }).parse(req.query);
    return lookupSales(pool, req.session!.tenantId, invoice ? Number(invoice) : undefined);
  });

  // Identity always comes from the session, never from the request.
  const parse = (req: any) => RefundInput.parse({ ...(req.body as object), tenantId: req.session.tenantId, approvedBy: req.session.userId });
  app.post('/refunds/preview', async (req) => refundSale(pool, parse(req), { dryRun: true }));
  app.post('/refunds', async (req, reply) => reply.code(201).send(await refundSale(pool, parse(req))));

  app.get('/refund/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).type('text/plain').send('Bad id');
    const r = (await pool.query(
      `SELECT r.*, s.invoice_no, t.registered_name, t.trade_name, t.tin, t.vat_registered, t.compliance_mode, t.address AS tenant_address,
              b.address AS branch_address, b.branch_code, tm.name AS terminal_name, tm.machine_id, tm.serial_no, tm.permit_no, u.name AS approver
       FROM refunds r JOIN sales s ON s.id = r.sale_id JOIN tenants t ON t.id = r.tenant_id JOIN branches b ON b.id = r.branch_id
       JOIN terminals tm ON tm.id = r.terminal_id JOIN users u ON u.id = r.approved_by
       WHERE r.id = $1 AND r.tenant_id = $2`, [id, req.session!.tenantId])).rows[0];
    if (!r) return reply.code(404).type('text/plain').send('Not found');
    const items = (await pool.query(
      `SELECT ri.*, si.name_snapshot, si.unit_price_centavos, si.vat_type, p.unit, p.is_weighed
       FROM refund_items ri JOIN sale_items si ON si.id = ri.sale_item_id JOIN products p ON p.id = ri.product_id
       WHERE ri.refund_id = $1 ORDER BY ri.id`, [id])).rows;

    const basic = r.compliance_mode === 'basic';
    const showVat = !basic && !!r.vat_registered;
    const row = (l: string, v: string, cls = '') => `<div class="r ${cls}"><span>${l}</span><span>${v}</span></div>`;
    const when = new Date(r.created_at).toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    const mark = (t: string) => (showVat ? (t === 'vat_exempt' ? ' (E)' : t === 'zero_rated' ? ' (Z)' : ' (V)') : '');
    const no = (n: unknown) => esc(String(n).padStart(8, '0'));
    return reply.type('text/html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Refund ${no(r.refund_no)}</title>
<style>
body{font:13px/1.4 ui-monospace,Menlo,monospace;background:#eee;margin:0;padding:16px}
.paper{width:302px;background:#fff;color:#000;margin:0 auto;padding:14px}
.c{text-align:center}.r{display:flex;justify-content:space-between;gap:8px}.b{font-weight:700}
hr{border:0;border-top:1px dashed #000;margin:8px 0}.small{font-size:11px}
.draft{border:1px solid #000;padding:4px;margin-bottom:8px;font-size:11px;text-align:center}
button{display:block;margin:12px auto;padding:8px 16px;font:inherit}
@media print{body{background:#fff;padding:0}.paper{width:72mm;padding:0}button{display:none}}
</style></head><body><div class="paper">
<div class="draft">DRAFT LAYOUT — NOT YET VERIFIED${basic ? '' : ' FOR BIR'}</div>
<div class="c b">${esc(r.registered_name)}</div>
${r.trade_name ? `<div class="c">${esc(r.trade_name)}</div>` : ''}
<div class="c">${esc(r.branch_address || r.tenant_address)}</div>
${basic ? '' : `<div class="c">${r.vat_registered ? 'VAT' : 'NON-VAT'} REG TIN: ${esc(r.tin)}${r.branch_code ? '-' + esc(r.branch_code) : ''}</div>`}
${!basic && r.machine_id ? `<div class="c small">MIN: ${esc(r.machine_id)} &nbsp; S/N: ${esc(r.serial_no)}</div>` : ''}
${!basic && r.permit_no ? `<div class="c small">PTU: ${esc(r.permit_no)}</div>` : ''}
<hr><div class="c b">${basic ? 'REFUND SLIP' : 'REFUND / CREDIT MEMO'}</div>
${row('Refund No.', no(r.refund_no))}
${row(basic ? 'Original slip No.' : 'Original invoice No.', no(r.invoice_no))}
${row('Date', esc(when))}
${row('Terminal', esc(r.terminal_name))}
${row('Approved by', esc(r.approver))}
<hr>
${items.map((i: any) => `<div>${esc(i.name_snapshot)}${i.restock ? '' : ' <span class="small">(not restocked)</span>'}</div>${row(
  `${i.is_weighed ? Number(i.qty).toFixed(3) + ' ' + esc(i.unit) : Number(i.qty)} x ${peso(i.unit_price_centavos)}${mark(i.vat_type)}`, peso(i.total_centavos))}`).join('')}
<hr>
${showVat ? row('VATable Sales', peso(r.vatable_sales_centavos)) + row('VAT-Exempt Sales', peso(r.vat_exempt_sales_centavos)) +
  row('Zero-Rated Sales', peso(r.zero_rated_sales_centavos)) + row('VAT (12%)', peso(r.vat_amount_centavos)) : ''}
${Number(r.discount_total_centavos) ? row('Less: Senior/PWD Discount', '-' + peso(r.discount_total_centavos)) : ''}
${row('TOTAL REFUNDED', peso(r.total_centavos), 'b')}
${row('Refunded by', esc(String(r.method).toUpperCase()))}
<hr><div class="small">Reason: ${esc(r.reason)}</div>
<hr><div class="small">Customer name: ______________________<br>Signature: _________________________</div>
${basic ? '<hr><div class="c small b">THIS IS NOT AN OFFICIAL DOCUMENT</div>' : ''}
</div><button onclick="window.print()">Print</button></body></html>`);
  });
}
