import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { PUBLIC, MANAGER_UP } from './auth.js';
import { SaleError } from './sales.js';

// End-of-day / shift close: count the drawer and compare with what the system expects. DRAFT: this is a store
// reconciliation tool, NOT an official BIR X or Z reading.
//
// Each close covers exactly the time from the previous close of the same terminal to this moment, so every sale,
// void and refund lands in exactly one close. Sales, refunds and voids stamp their time while holding the terminal
// row lock, and the close takes the same lock, so nothing can slip between two closes.

const n = Number;

export async function computeClose(db: PoolClient | Pool, tenantId: string, terminalId: string, periodEnd: Date | null) {
  const term = (await db.query(`SELECT id, name, branch_id FROM terminals WHERE id = $1 AND tenant_id = $2`, [terminalId, tenantId])).rows[0];
  if (!term) throw new SaleError('Unknown terminal');
  const last = (await db.query(
    `SELECT close_no, period_end, left_in_drawer_centavos FROM day_closes WHERE terminal_id = $1 ORDER BY close_no DESC LIMIT 1`, [terminalId])).rows[0];
  const start: Date | null = last ? last.period_end : null;
  const end = periodEnd ?? (await db.query(`SELECT clock_timestamp() AS t`)).rows[0].t as Date;
  const opening = last ? n(last.left_in_drawer_centavos) : 0;
  const win = (col: string) => `($2::timestamptz IS NULL OR ${col} > $2) AND ${col} <= $3`;
  const args = [terminalId, start, end];

  // Cash that came in: cash payments of sales made in this period (even if voided later: the cash was in the drawer).
  const cashSales = n((await db.query(
    `SELECT COALESCE(sum(p.amount_centavos),0) v FROM payments p JOIN sales s ON s.id = p.sale_id
     WHERE s.terminal_id = $1 AND p.method = 'cash' AND ${win('s.created_at')}`, args)).rows[0].v);
  // Cash that went out: sales voided in this period (the customer got their cash back), and cash refunds.
  const voidRows = (await db.query(
    `SELECT count(DISTINCT s.id) cnt, COALESCE(sum(s.total_centavos),0) total FROM voids v JOIN sales s ON s.id = v.sale_id
     WHERE s.terminal_id = $1 AND ${win('v.created_at')}`, args)).rows[0];
  const cashVoided = n((await db.query(
    `SELECT COALESCE(sum(p.amount_centavos),0) v FROM payments p JOIN voids v ON v.sale_id = p.sale_id JOIN sales s ON s.id = p.sale_id
     WHERE s.terminal_id = $1 AND p.method = 'cash' AND ${win('v.created_at')}`, args)).rows[0].v);
  const cashRefunds = n((await db.query(
    `SELECT COALESCE(sum(r.total_centavos),0) v FROM refunds r WHERE r.terminal_id = $1 AND r.method = 'cash' AND ${win('r.created_at')}`, args)).rows[0].v);
  const expected = opening + cashSales - cashVoided - cashRefunds;

  // Summary figures for the printout (sales still counted as completed today; non-cash money to reconcile with the bank / e-wallet).
  const t = (await db.query(
    `SELECT count(*) cnt, COALESCE(sum(total_centavos),0) net, COALESCE(sum(vatable_sales_centavos),0) vatable, COALESCE(sum(vat_amount_centavos),0) vat,
            COALESCE(sum(vat_exempt_sales_centavos),0) exempt, COALESCE(sum(zero_rated_sales_centavos),0) zero, COALESCE(sum(discount_total_centavos),0) discount,
            min(invoice_no) first_no, max(invoice_no) last_no
     FROM sales s WHERE s.terminal_id = $1 AND s.status = 'completed' AND ${win('s.created_at')}`, args)).rows[0];
  const pays = (await db.query(
    `SELECT p.method, sum(p.amount_centavos) amt FROM payments p JOIN sales s ON s.id = p.sale_id
     WHERE s.terminal_id = $1 AND s.status = 'completed' AND ${win('s.created_at')} GROUP BY p.method ORDER BY p.method`, args)).rows;
  const rfs = (await db.query(
    `SELECT r.method, count(*) cnt, sum(r.total_centavos) amt FROM refunds r WHERE r.terminal_id = $1 AND ${win('r.created_at')} GROUP BY r.method ORDER BY r.method`, args)).rows;
  const summary = {
    salesCount: n(t.cnt), netSales: n(t.net), vatableSales: n(t.vatable), vatAmount: n(t.vat), vatExemptSales: n(t.exempt),
    zeroRatedSales: n(t.zero), discounts: n(t.discount),
    firstInvoice: t.first_no == null ? null : n(t.first_no), lastInvoice: t.last_no == null ? null : n(t.last_no),
    paymentsByMethod: Object.fromEntries(pays.map((r) => [r.method, n(r.amt)])) as Record<string, number>,
    refundCount: rfs.reduce((a, r) => a + n(r.cnt), 0), refundTotal: rfs.reduce((a, r) => a + n(r.amt), 0),
    refundsByMethod: Object.fromEntries(rfs.map((r) => [r.method, n(r.amt)])) as Record<string, number>,
    voidCount: n(voidRows.cnt),
  };
  return { terminal: { id: term.id as string, name: term.name as string, branchId: term.branch_id as string },
    closeNo: last ? n(last.close_no) + 1 : 1, periodStart: start, periodEnd: end, openingFloat: opening,
    cashSales, cashVoided, cashRefunds, expectedCash: expected, summary };
}

export const CloseInput = z.object({
  tenantId: z.string().uuid(), terminalId: z.string().uuid(), closedBy: z.string().uuid(),
  countedCashCentavos: z.number().int().min(0).max(100_000_000_00),
  leftInDrawerCentavos: z.number().int().min(0),
  note: z.string().trim().max(300).optional(),
});
export type CloseInput = z.infer<typeof CloseInput>;

export async function closeDay(pool: Pool, rawInput: CloseInput) {
  const input = CloseInput.parse(rawInput);
  if (input.leftInDrawerCentavos > input.countedCashCentavos) throw new SaleError('You cannot leave more in the drawer than you counted');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const who = (await client.query(`SELECT role FROM users WHERE id = $1 AND tenant_id = $2 AND active`, [input.closedBy, input.tenantId])).rows[0];
    if (!who || !['manager', 'owner'].includes(who.role)) throw new SaleError('Only a manager or owner can close the day');
    // Taking this lock makes every other sale / void / refund on the terminal wait until we are done.
    const term = (await client.query(
      `UPDATE terminals SET last_close_no = last_close_no + 1 WHERE id = $1 AND tenant_id = $2 RETURNING last_close_no, branch_id`,
      [input.terminalId, input.tenantId])).rows[0];
    if (!term) throw new SaleError('Unknown terminal');
    const end = (await client.query(`SELECT clock_timestamp() AS t`)).rows[0].t as Date;
    const c = await computeClose(client, input.tenantId, input.terminalId, end);
    const difference = input.countedCashCentavos - c.expectedCash;
    if (difference !== 0 && !input.note) throw new SaleError('The count does not match what the system expects. Please add a note explaining the difference.');
    const id = (await client.query(
      `INSERT INTO day_closes (tenant_id, branch_id, terminal_id, close_no, period_start, period_end, opening_float_centavos, cash_sales_centavos,
         cash_voided_centavos, cash_refunds_centavos, expected_cash_centavos, counted_cash_centavos, difference_centavos, left_in_drawer_centavos,
         closed_by, note, summary, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$6) RETURNING id`,
      [input.tenantId, term.branch_id, input.terminalId, n(term.last_close_no), c.periodStart, end, c.openingFloat, c.cashSales, c.cashVoided,
       c.cashRefunds, c.expectedCash, input.countedCashCentavos, difference, input.leftInDrawerCentavos, input.closedBy, input.note ?? null,
       JSON.stringify(c.summary)])).rows[0].id as string;
    await client.query(`INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'day.close',$3)`,
      [input.tenantId, input.closedBy, JSON.stringify({ closeId: id, terminalId: input.terminalId, closeNo: n(term.last_close_no),
        expected: c.expectedCash, counted: input.countedCashCentavos, difference })]);
    await client.query('COMMIT');
    return { closeId: id, closeNo: n(term.last_close_no), expectedCash: c.expectedCash, countedCash: input.countedCashCentavos, difference };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const peso = (c: number | string) => '₱' + (Number(c) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function registerDayClose(app: FastifyInstance, pool: Pool) {
  PUBLIC.add('GET /closing'); // the page itself; its data needs a manager or owner
  for (const k of ['GET /closing/preview', 'POST /closing', 'GET /closing/history', 'GET /closing/:id']) MANAGER_UP.add(k);

  app.get('/closing', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/closing.html', import.meta.url), 'utf8')));

  const firstTerminal = async (tenantId: string) =>
    (await pool.query(`SELECT id FROM terminals WHERE tenant_id = $1 ORDER BY created_at, name LIMIT 1`, [tenantId])).rows[0]?.id as string | undefined;
  const terminalFrom = async (req: any, raw?: string) => {
    const id = raw ?? (await firstTerminal(req.session.tenantId));
    if (!id) throw new SaleError('No terminal is set up for this store');
    return id;
  };

  app.get('/closing/preview', async (req) => {
    const q = z.object({ terminalId: z.string().uuid().optional() }).parse(req.query);
    const s = req.session!;
    const terminals = (await pool.query(`SELECT id, name FROM terminals WHERE tenant_id = $1 ORDER BY created_at, name`, [s.tenantId])).rows;
    return { terminals, ...(await computeClose(pool, s.tenantId, await terminalFrom(req, q.terminalId), null)) };
  });

  app.post('/closing', async (req, reply) => {
    const s = req.session!;
    const b = z.object({ terminalId: z.string().uuid().optional(), countedCashCentavos: z.number(), leftInDrawerCentavos: z.number(), note: z.string().optional() }).strict().parse(req.body);
    return reply.code(201).send(await closeDay(pool, CloseInput.parse({
      tenantId: s.tenantId, closedBy: s.userId, terminalId: await terminalFrom(req, b.terminalId),
      countedCashCentavos: b.countedCashCentavos, leftInDrawerCentavos: b.leftInDrawerCentavos, note: b.note })));
  });

  app.get('/closing/history', async (req) => {
    const q = z.object({ terminalId: z.string().uuid().optional() }).parse(req.query);
    const rows = (await pool.query(
      `SELECT d.id, d.close_no, d.period_end, d.expected_cash_centavos, d.counted_cash_centavos, d.difference_centavos, u.name AS closed_by
       FROM day_closes d JOIN users u ON u.id = d.closed_by WHERE d.tenant_id = $1 AND d.terminal_id = $2 ORDER BY d.close_no DESC LIMIT 30`,
      [req.session!.tenantId, await terminalFrom(req, q.terminalId)])).rows;
    return rows.map((r) => ({ id: r.id, closeNo: n(r.close_no), closedAt: r.period_end, expected: n(r.expected_cash_centavos),
      counted: n(r.counted_cash_centavos), difference: n(r.difference_centavos), closedBy: r.closed_by }));
  });

  app.get('/closing/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).type('text/plain').send('Bad id');
    const d = (await pool.query(
      `SELECT d.*, t.registered_name, t.compliance_mode, t.vat_registered, tm.name AS terminal_name, u.name AS closer
       FROM day_closes d JOIN tenants t ON t.id = d.tenant_id JOIN terminals tm ON tm.id = d.terminal_id JOIN users u ON u.id = d.closed_by
       WHERE d.id = $1 AND d.tenant_id = $2`, [id, req.session!.tenantId])).rows[0];
    if (!d) return reply.code(404).type('text/plain').send('Not found');
    const sm = d.summary as any;
    const showVat = d.compliance_mode !== 'basic' && !!d.vat_registered;
    const row = (l: string, v: string, cls = '') => `<div class="r ${cls}"><span>${l}</span><span>${v}</span></div>`;
    const when = (x: unknown) => x ? new Date(x as string).toLocaleString('en-PH', { timeZone: 'Asia/Manila' }) : 'the beginning';
    const diff = n(d.difference_centavos);
    return reply.type('text/html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Close ${esc(d.close_no)}</title>
<style>
body{font:13px/1.4 ui-monospace,Menlo,monospace;background:#eee;margin:0;padding:16px}
.paper{width:302px;background:#fff;color:#000;margin:0 auto;padding:14px}
.c{text-align:center}.r{display:flex;justify-content:space-between;gap:8px}.b{font-weight:700}
hr{border:0;border-top:1px dashed #000;margin:8px 0}.small{font-size:11px}
.draft{border:1px solid #000;padding:4px;margin-bottom:8px;font-size:11px;text-align:center}
button{display:block;margin:12px auto;padding:8px 16px;font:inherit}
@media print{body{background:#fff;padding:0}.paper{width:72mm;padding:0}button{display:none}}
</style></head><body><div class="paper">
<div class="draft">STORE CASH CLOSE — NOT A BIR X/Z READING</div>
<div class="c b">${esc(d.registered_name)}</div>
<div class="c b">END-OF-DAY CLOSE #${esc(String(d.close_no).padStart(4, '0'))}</div>
${row('Terminal', esc(d.terminal_name))}
${row('From', esc(when(d.period_start)))}
${row('To', esc(when(d.period_end)))}
${row('Closed by', esc(d.closer))}
<hr>
${row('Sales', String(sm.salesCount || 0))}
${sm.firstInvoice != null ? row('Invoices', esc(`${String(sm.firstInvoice).padStart(8, '0')} - ${String(sm.lastInvoice).padStart(8, '0')}`)) : ''}
${showVat ? row('VATable Sales', peso(sm.vatableSales || 0)) + row('VAT (12%)', peso(sm.vatAmount || 0)) + row('VAT-Exempt Sales', peso(sm.vatExemptSales || 0)) + row('Zero-Rated Sales', peso(sm.zeroRatedSales || 0)) : ''}
${sm.discounts ? row('Senior/PWD discounts', '-' + peso(sm.discounts)) : ''}
${row('NET SALES', peso(sm.netSales || 0), 'b')}
${sm.refundCount ? row(`Refunds (${sm.refundCount})`, '-' + peso(sm.refundTotal)) : ''}
${sm.voidCount ? row('Voided sales', String(sm.voidCount)) : ''}
<hr><div class="b">Payments received</div>
${Object.entries(sm.paymentsByMethod || {}).map(([k, v]) => row(esc(k.toUpperCase()), peso(v as number))).join('')}
${Object.entries(sm.refundsByMethod || {}).map(([k, v]) => row('Refunded ' + esc(k.toUpperCase()), '-' + peso(v as number))).join('')}
<hr><div class="b">Cash drawer</div>
${row('Opening float', peso(d.opening_float_centavos))}
${row('+ Cash sales', peso(d.cash_sales_centavos))}
${n(d.cash_voided_centavos) ? row('- Cash from voids', peso(d.cash_voided_centavos)) : ''}
${n(d.cash_refunds_centavos) ? row('- Cash refunds', peso(d.cash_refunds_centavos)) : ''}
${row('EXPECTED CASH', peso(d.expected_cash_centavos), 'b')}
${row('COUNTED CASH', peso(d.counted_cash_centavos), 'b')}
${row(diff === 0 ? 'DIFFERENCE' : diff < 0 ? 'SHORT' : 'OVER', diff === 0 ? peso(0) : peso(Math.abs(diff)), 'b')}
${row('Left in drawer', peso(d.left_in_drawer_centavos))}
${row('To deposit / take out', peso(n(d.counted_cash_centavos) - n(d.left_in_drawer_centavos)))}
${d.note ? `<hr><div class="small">Note: ${esc(d.note)}</div>` : ''}
<hr><div class="small">Counted by: ______________________<br>Checked by: ______________________</div>
</div><button onclick="window.print()">Print</button></body></html>`);
  });
}
