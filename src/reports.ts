import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

// DRAFT daily report. NOT the BIR X/Z reading format; that must be verified before use.
// Reports by SALE date (Asia/Manila). A sale voided later disappears from its day's totals.

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const peso = (c: number) =>
  '₱' + (c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const ReportQuery = z.object({
  tenantId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((d) => !isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d, 'Invalid date').optional(),
  format: z.enum(['json', 'html']).optional(),
});

export async function dailyReport(pool: Pool, tenantId: string, date?: string) {
  const d = date ?? (await pool.query(`SELECT (now() AT TIME ZONE 'Asia/Manila')::date::text AS d`)).rows[0].d;
  const inDay = `s.tenant_id = $1
    AND s.created_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Manila'
    AND s.created_at <  (($2::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila'`;
  const args = [tenantId, d];
  const tn = (await pool.query(`SELECT compliance_mode, vat_registered FROM tenants WHERE id = $1`, [tenantId])).rows[0];
  const mode = tn?.compliance_mode === 'basic' ? 'basic' : 'bir';
  const vat = mode === 'bir' && !!tn?.vat_registered;

  const t = (await pool.query(
    `SELECT count(*) n,
            COALESCE(sum(vatable_sales_centavos),0) vatable, COALESCE(sum(vat_amount_centavos),0) vat,
            COALESCE(sum(vat_exempt_sales_centavos),0) exempt, COALESCE(sum(zero_rated_sales_centavos),0) zero,
            COALESCE(sum(discount_total_centavos),0) discount, COALESCE(sum(total_centavos),0) total
     FROM sales s WHERE ${inDay} AND s.status = 'completed'`, args)).rows[0];

  const disc = await pool.query(
    `SELECT sd.kind, sum(sd.amount_centavos) amt FROM sale_discounts sd JOIN sales s ON s.id = sd.sale_id
     WHERE ${inDay} AND s.status = 'completed' GROUP BY sd.kind`, args);
  const pays = await pool.query(
    `SELECT p.method, sum(p.amount_centavos) amt FROM payments p JOIN sales s ON s.id = p.sale_id
     WHERE ${inDay} AND s.status = 'completed' GROUP BY p.method ORDER BY p.method`, args);
  const voided = (await pool.query(
    `SELECT count(*) n, COALESCE(sum(total_centavos),0) total FROM sales s WHERE ${inDay} AND s.status = 'voided'`, args)).rows[0];
  const terms = await pool.query(
    `SELECT tm.name, min(s.invoice_no) first, max(s.invoice_no) last, count(*) issued
     FROM sales s JOIN terminals tm ON tm.id = s.terminal_id WHERE ${inDay} GROUP BY tm.name ORDER BY tm.name`, args);

  const n = Number;
  return {
    date: d as string,
    mode: mode as 'bir' | 'basic', vat,
    salesCount: n(t.n),
    vatableSales: n(t.vatable), vatAmount: n(t.vat), vatExemptSales: n(t.exempt), zeroRatedSales: n(t.zero),
    grossSales: n(t.vatable) + n(t.vat) + n(t.exempt) + n(t.zero),
    discounts: Object.fromEntries(disc.rows.map((r) => [r.kind, n(r.amt)])) as Record<string, number>,
    discountTotal: n(t.discount),
    netSales: n(t.total),
    payments: Object.fromEntries(pays.rows.map((r) => [r.method, n(r.amt)])) as Record<string, number>,
    voided: { count: n(voided.n), total: n(voided.total) },
    terminals: terms.rows.map((r) => ({ name: r.name as string, firstInvoice: n(r.first), lastInvoice: n(r.last), issued: n(r.issued) })),
  };
}

type Report = Awaited<ReturnType<typeof dailyReport>>;

function renderHtml(r: Report): string {
  const row = (l: string, v: string, cls = '') => `<div class="r ${cls}"><span>${l}</span><span>${v}</span></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Daily report ${esc(r.date)}</title>
<style>
body{font:13px/1.4 ui-monospace,Menlo,monospace;background:#eee;margin:0;padding:16px}
.paper{width:302px;background:#fff;color:#000;margin:0 auto;padding:14px}
.c{text-align:center}.r{display:flex;justify-content:space-between;gap:8px}.b{font-weight:700}
hr{border:0;border-top:1px dashed #000;margin:8px 0}.small{font-size:11px}
.draft{border:1px solid #000;padding:4px;margin-bottom:8px;font-size:11px;text-align:center}
button{display:block;margin:12px auto;padding:8px 16px;font:inherit}
@media print{body{background:#fff;padding:0}.paper{width:72mm;padding:0}button{display:none}}
</style></head><body><div class="paper">
${r.mode === 'bir' ? '<div class="draft">DRAFT DAILY REPORT — NOT A BIR X/Z READING</div>' : ''}
<div class="c b">SALES REPORT</div><div class="c">${esc(r.date)}</div><hr>
${row('Invoices (completed)', String(r.salesCount))}
${r.vat ? [row('VATable Sales', peso(r.vatableSales)), row('VAT (12%)', peso(r.vatAmount)), row('VAT-Exempt Sales', peso(r.vatExemptSales)), row('Zero-Rated Sales', peso(r.zeroRatedSales))].join('') : ''}
${row('Gross Sales', peso(r.grossSales))}
${Object.entries(r.discounts).map(([k, v]) => row('Less: ' + esc(k.toUpperCase()), '-' + peso(v))).join('')}
${row('NET SALES', peso(r.netSales), 'b')}<hr>
${Object.entries(r.payments).map(([k, v]) => row(esc(k.toUpperCase()), peso(v))).join('') || '<div class="small">No payments</div>'}<hr>
${row('Voided sales', `${r.voided.count} / ${peso(r.voided.total)}`)}<hr>
${r.terminals.map((t) => `<div>${esc(t.name)}</div><div class="small">Invoices #${t.firstInvoice} to #${t.lastInvoice} (${t.issued} issued)</div>`).join('') || '<div class="small">No invoices issued</div>'}
</div><button onclick="window.print()">Print</button></body></html>`;
}

export function registerReports(app: FastifyInstance, pool: Pool) {
  // TODO: authentication. Reports should be limited to managers/owners.
  app.get('/reports/daily', async (req, reply) => {
    const q = ReportQuery.parse(req.query);
    const r = await dailyReport(pool, q.tenantId, q.date);
    return q.format === 'html' ? reply.type('text/html').send(renderHtml(r)) : r;
  });
}
