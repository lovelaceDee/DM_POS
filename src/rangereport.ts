import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { PUBLIC, MANAGER_UP } from './auth.js';
import { SaleError } from './sales.js';

// Sales report for any date range (Asia/Manila days). Reports by SALE date:
// a sale voided later disappears from its day's totals. Draft: NOT a BIR X/Z reading.

const MAX_DAYS = 366;
const isDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
export const addDays = (d: string, n: number) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const weekday = (d: string) => new Date(d + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
const todayManila = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;

export const PRESETS = ['today', 'yesterday', 'this_week', 'last_week', 'last_7_days', 'this_month', 'last_month', 'last_30_days', 'this_year'] as const;

// Weeks run Monday to Sunday.
export function resolveRange(q: { preset?: string; from?: string; to?: string }, today: string) {
  let from: string, to: string;
  if (q.preset) {
    const monday = addDays(today, -((weekday(today) + 6) % 7));
    const monthStart = today.slice(0, 8) + '01';
    const lastMonthEnd = addDays(monthStart, -1);
    const table: Record<string, [string, string]> = {
      today: [today, today], yesterday: [addDays(today, -1), addDays(today, -1)],
      this_week: [monday, today], last_week: [addDays(monday, -7), addDays(monday, -1)],
      last_7_days: [addDays(today, -6), today], this_month: [monthStart, today],
      last_month: [lastMonthEnd.slice(0, 8) + '01', lastMonthEnd],
      last_30_days: [addDays(today, -29), today], this_year: [today.slice(0, 4) + '-01-01', today],
    };
    if (!table[q.preset]) throw new SaleError('Unknown date range');
    [from, to] = table[q.preset];
  } else if (!q.from && !q.to) { from = to = today; }
  else if (!q.from || !q.to) throw new SaleError('Choose both a start date and an end date');
  else {
    if (!isDate(q.from) || !isDate(q.to)) throw new SaleError('Dates must look like 2026-12-31');
    [from, to] = [q.from, q.to];
  }
  if (from > to) throw new SaleError('The start date must be on or before the end date');
  if (daysBetween(from, to) > MAX_DAYS) throw new SaleError(`Please choose a range of ${MAX_DAYS} days or less`);
  return { from, to };
}

export async function rangeReport(pool: Pool, tenantId: string, from: string, to: string) {
  const inRange = `s.tenant_id = $1
    AND s.created_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Manila'
    AND s.created_at <  (($3::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila'`;
  const args = [tenantId, from, to];
  const n = Number;

  const tn = (await pool.query(`SELECT compliance_mode, vat_registered FROM tenants WHERE id = $1`, [tenantId])).rows[0];
  const mode = tn?.compliance_mode === 'basic' ? 'basic' : 'bir';
  const vat = mode === 'bir' && !!tn?.vat_registered;

  const t = (await pool.query(
    `SELECT count(*) n,
            COALESCE(sum(vatable_sales_centavos),0) vatable, COALESCE(sum(vat_amount_centavos),0) vat,
            COALESCE(sum(vat_exempt_sales_centavos),0) exempt, COALESCE(sum(zero_rated_sales_centavos),0) zero,
            COALESCE(sum(discount_total_centavos),0) discount, COALESCE(sum(total_centavos),0) total
     FROM sales s WHERE ${inRange} AND s.status = 'completed'`, args)).rows[0];
  const disc = await pool.query(
    `SELECT sd.kind, sum(sd.amount_centavos) amt FROM sale_discounts sd JOIN sales s ON s.id = sd.sale_id
     WHERE ${inRange} AND s.status = 'completed' GROUP BY sd.kind`, args);
  const pays = await pool.query(
    `SELECT p.method, sum(p.amount_centavos) amt FROM payments p JOIN sales s ON s.id = p.sale_id
     WHERE ${inRange} AND s.status = 'completed' GROUP BY p.method ORDER BY p.method`, args);
  const voided = (await pool.query(
    `SELECT count(*) n, COALESCE(sum(total_centavos),0) total FROM sales s WHERE ${inRange} AND s.status = 'voided'`, args)).rows[0];
  const terms = await pool.query(
    `SELECT tm.name, min(s.invoice_no) first, max(s.invoice_no) last, count(*) issued
     FROM sales s JOIN terminals tm ON tm.id = s.terminal_id WHERE ${inRange} GROUP BY tm.name ORDER BY tm.name`, args);
  const days = await pool.query(
    `SELECT (s.created_at AT TIME ZONE 'Asia/Manila')::date::text d,
            count(*) FILTER (WHERE s.status = 'completed') n,
            COALESCE(sum(s.total_centavos) FILTER (WHERE s.status = 'completed'), 0) net,
            count(*) FILTER (WHERE s.status = 'voided') v
     FROM sales s WHERE ${inRange} GROUP BY 1 ORDER BY 1`, args);
  const top = await pool.query(
    `SELECT si.name_snapshot name, sum(si.qty) qty, sum(si.line_total_centavos) revenue
     FROM sale_items si JOIN sales s ON s.id = si.sale_id
     WHERE ${inRange} AND s.status = 'completed' GROUP BY si.name_snapshot ORDER BY revenue DESC LIMIT 10`, args);

  // Refunds are counted on the day they are given (money out on that day), not the day of the original sale.
  const inRangeR = `r.tenant_id = $1
    AND r.created_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Manila'
    AND r.created_at <  (($3::date) + 1)::timestamp AT TIME ZONE 'Asia/Manila'`;
  const rf = (await pool.query(
    `SELECT count(*) n, COALESCE(sum(total_centavos),0) total, COALESCE(sum(vatable_sales_centavos),0) vatable, COALESCE(sum(vat_amount_centavos),0) vat,
            COALESCE(sum(vat_exempt_sales_centavos),0) exempt, COALESCE(sum(zero_rated_sales_centavos),0) zero, COALESCE(sum(discount_total_centavos),0) discount
     FROM refunds r WHERE ${inRangeR}`, args)).rows[0];
  const rfm = await pool.query(`SELECT r.method, sum(r.total_centavos) amt FROM refunds r WHERE ${inRangeR} GROUP BY r.method ORDER BY r.method`, args);
  const rfd = await pool.query(
    `SELECT (r.created_at AT TIME ZONE 'Asia/Manila')::date::text d, sum(r.total_centavos) amt FROM refunds r WHERE ${inRangeR} GROUP BY 1`, args);
  const refundByDate = new Map(rfd.rows.map((r) => [r.d as string, n(r.amt)]));

  const byDate = new Map(days.rows.map((r) => [r.d as string, r]));
  const byDay: { date: string; salesCount: number; netSales: number; voided: number; refunds: number }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const r = byDate.get(d);
    byDay.push({ date: d, salesCount: r ? n(r.n) : 0, netSales: r ? n(r.net) : 0, voided: r ? n(r.v) : 0, refunds: refundByDate.get(d) ?? 0 });
  }

  return {
    from, to, days: daysBetween(from, to), mode: mode as 'bir' | 'basic', vat,
    salesCount: n(t.n),
    vatableSales: n(t.vatable), vatAmount: n(t.vat), vatExemptSales: n(t.exempt), zeroRatedSales: n(t.zero),
    grossSales: n(t.vatable) + n(t.vat) + n(t.exempt) + n(t.zero),
    discounts: Object.fromEntries(disc.rows.map((r) => [r.kind, n(r.amt)])) as Record<string, number>,
    discountTotal: n(t.discount),
    netSales: n(t.total),
    refunds: {
      count: n(rf.n), total: n(rf.total), vatableSales: n(rf.vatable), vatAmount: n(rf.vat), vatExemptSales: n(rf.exempt),
      zeroRatedSales: n(rf.zero), discount: n(rf.discount),
      byMethod: Object.fromEntries(rfm.rows.map((r) => [r.method, n(r.amt)])) as Record<string, number>,
    },
    netAfterRefunds: n(t.total) - n(rf.total),
    payments: Object.fromEntries(pays.rows.map((r) => [r.method, n(r.amt)])) as Record<string, number>,
    voided: { count: n(voided.n), total: n(voided.total) },
    terminals: terms.rows.map((r) => ({ name: r.name as string, firstInvoice: n(r.first), lastInvoice: n(r.last), issued: n(r.issued) })),
    byDay,
    topProducts: top.rows.map((r) => ({ name: r.name as string, qty: n(r.qty), revenue: n(r.revenue) })),
  };
}

export function registerRangeReport(app: FastifyInstance, pool: Pool) {
  PUBLIC.add('GET /reports');            // the page itself; its data is manager-only
  MANAGER_UP.add('GET /reports/range');
  app.get('/reports', async (_req, reply) =>
    reply.type('text/html').send(await readFile(new URL('../public/reports.html', import.meta.url), 'utf8')));
  app.get('/reports/range', async (req) => {
    const q = z.object({ preset: z.string().optional(), from: z.string().optional(), to: z.string().optional() }).parse(req.query);
    const { from, to } = resolveRange(q, todayManila());
    return rangeReport(pool, req.session!.tenantId, from, to);
  });
}
