import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

// DRAFT layouts. The BIR invoice field list must be verified against RR 7-2024 Sec. 6(B),
// RMO 24-2023 and current BIR issuances before real use. Basic mode wording is also unverified.

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const peso = (c: number | string) =>
  '₱' + (Number(c) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function registerReceipt(app: FastifyInstance, pool: Pool) {
  app.get('/receipt/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).type('text/plain').send('Bad id');

    const s = (await pool.query(
      `SELECT s.*, t.registered_name, t.trade_name, t.tin, t.vat_registered, t.compliance_mode, t.address AS tenant_address,
              b.name AS branch_name, b.address AS branch_address, b.branch_code,
              tm.name AS terminal_name, tm.machine_id, tm.serial_no, tm.permit_no,
              u.name AS cashier_name
       FROM sales s
       JOIN tenants t ON t.id = s.tenant_id
       JOIN branches b ON b.id = s.branch_id
       JOIN terminals tm ON tm.id = s.terminal_id
       JOIN users u ON u.id = s.cashier_id
       WHERE s.id = $1`, [id])).rows[0];
    if (!s) return reply.code(404).type('text/plain').send('Not found');

    const items = (await pool.query(`SELECT si.*, p.unit, p.is_weighed FROM sale_items si JOIN products p ON p.id = si.product_id WHERE si.sale_id=$1`, [id])).rows;
    const disc = (await pool.query(`SELECT * FROM sale_discounts WHERE sale_id=$1`, [id])).rows;
    const pays = (await pool.query(`SELECT * FROM payments WHERE sale_id=$1`, [id])).rows;
    const voided = (await pool.query(`SELECT 1 FROM voids WHERE sale_id=$1`, [id])).rowCount! > 0;

    const basic = s.compliance_mode === 'basic';
    const showVat = !basic && !!s.vat_registered;
    const row = (l: string, v: string, cls = '') => `<div class="r ${cls}"><span>${l}</span><span>${v}</span></div>`;
    const when = new Date(s.created_at).toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
    const mark = (t: string) => (showVat ? (t === 'vat_exempt' ? ' (E)' : t === 'zero_rated' ? ' (Z)' : ' (V)') : '');

    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${basic ? 'Sales slip' : 'Invoice'} ${esc(String(s.invoice_no).padStart(8, '0'))}</title>
<style>
body{font:13px/1.4 ui-monospace,Menlo,monospace;background:#eee;margin:0;padding:16px}
.paper{width:302px;background:#fff;color:#000;margin:0 auto;padding:14px}
.c{text-align:center}.r{display:flex;justify-content:space-between;gap:8px}.b{font-weight:700}
hr{border:0;border-top:1px dashed #000;margin:8px 0}.small{font-size:11px}
.draft{border:1px solid #000;padding:4px;margin-bottom:8px;font-size:11px;text-align:center}
button{display:block;margin:12px auto;padding:8px 16px;font:inherit}
@media print{body{background:#fff;padding:0}.paper{width:72mm;padding:0}button{display:none}}
</style></head><body><div class="paper">
${basic ? '' : '<div class="draft">DRAFT LAYOUT — NOT YET VERIFIED FOR BIR</div>'}
${voided ? '<div class="draft b">*** VOIDED ***</div>' : ''}
<div class="c b">${esc(s.registered_name)}</div>
${s.trade_name ? `<div class="c">${esc(s.trade_name)}</div>` : ''}
<div class="c">${esc(s.branch_address || s.tenant_address)}</div>
${basic ? '' : `<div class="c">${s.vat_registered ? 'VAT' : 'NON-VAT'} REG TIN: ${esc(s.tin)}${s.branch_code ? '-' + esc(s.branch_code) : ''}</div>`}
${!basic && s.machine_id ? `<div class="c small">MIN: ${esc(s.machine_id)} &nbsp; S/N: ${esc(s.serial_no)}</div>` : ''}
${!basic && s.permit_no ? `<div class="c small">PTU: ${esc(s.permit_no)}</div>` : ''}
<hr><div class="c b">${basic ? 'SALES SLIP' : 'SALES INVOICE'}</div>
${row(basic ? 'Slip No.' : 'Invoice No.', esc(String(s.invoice_no).padStart(8, '0')))}
${row('Date', esc(when))}
${row('Terminal', esc(s.terminal_name))}
${row('Cashier', esc(s.cashier_name))}
<hr>
${items.map((i: any) => `<div>${esc(i.name_snapshot)}</div>${row(`${i.is_weighed ? Number(i.qty).toFixed(3) + ' ' + esc(i.unit) + ' x ' + peso(i.unit_price_centavos) + '/' + esc(i.unit) : Number(i.qty) + ' x ' + peso(i.unit_price_centavos)}${mark(i.vat_type)}`, peso(i.line_total_centavos))}`).join('')}
<hr>
${showVat
  ? row('VATable Sales', peso(s.vatable_sales_centavos)) + row('VAT-Exempt Sales', peso(s.vat_exempt_sales_centavos)) +
    row('Zero-Rated Sales', peso(s.zero_rated_sales_centavos)) + row('VAT (12%)', peso(s.vat_amount_centavos))
  : (Number(s.discount_total_centavos) ? row(basic ? 'Subtotal' : 'Sales (Non-VAT)', peso(Number(s.total_centavos) + Number(s.discount_total_centavos))) : '')}
${Number(s.discount_total_centavos) ? row('Less: Senior/PWD Discount', '-' + peso(s.discount_total_centavos)) : ''}
${row(basic ? 'TOTAL' : 'TOTAL AMOUNT DUE', peso(s.total_centavos), 'b')}
<hr>
${pays.map((p: any) => row(esc(String(p.method).toUpperCase()), peso(p.amount_centavos))).join('')}
${disc.map((d: any) => `<hr><div class="small">${esc(String(d.kind).toUpperCase())} DISCOUNT<br>Name: ${esc(d.customer_name)}<br>ID No.: ${esc(d.customer_id_no)}<br>Signature: ______________________</div>`).join('')}
${basic
  ? '<hr><div class="c small b">THIS IS NOT AN OFFICIAL INVOICE</div>'
  : '<hr><div class="small">Customer name: ______________________<br>Address: ___________________________<br>TIN: _______________________________</div><hr><div class="c small">POS provider / accreditation details: TBD</div>'}
</div><button onclick="window.print()">Print</button></body></html>`;
    return reply.type('text/html').send(html);
  });
}
