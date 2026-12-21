import type { Pool } from 'pg';
import { z } from 'zod';
import { computeSale, lineGross, type CartLine, type VatType } from './tax.js';
import { applyTaxMode, loadTenantTax } from './mode.js';

export const SaleInput = z.object({
  tenantId: z.string().uuid(),
  terminalId: z.string().uuid(),
  cashierId: z.string().uuid(),
  items: z.array(z.object({
    productId: z.string().uuid(),
    qty: z.number().positive(),
  })).min(1),
  seniorPwd: z.object({
    kind: z.enum(['senior', 'pwd']),
    customerName: z.string().min(1),
    idNo: z.string().min(1),
  }).optional(),
  payments: z.array(z.object({
    method: z.enum(['cash', 'card', 'gcash', 'maya', 'other']),
    amountCentavos: z.number().int().positive(),
    reference: z.string().optional(),
  })).min(1),
});
export type SaleInput = z.infer<typeof SaleInput>;

export class SaleError extends Error {}

// Piece items must be whole numbers. Weighed items may have up to 3 decimals (0.350 kg).
export const MAX_QTY = 99_999;
export function checkQty(name: string, qty: number, isWeighed: boolean, unit: string) {
  if (!Number.isFinite(qty) || qty <= 0) throw new SaleError(`Quantity for ${name} must be more than zero`);
  if (qty > MAX_QTY) throw new SaleError(`Quantity for ${name} is too large`);
  if (isWeighed) {
    if (Math.abs(qty * 1000 - Math.round(qty * 1000)) > 1e-6)
      throw new SaleError(`${name} is sold by weight. Use at most 3 decimals (for example 0.350 ${unit})`);
  } else if (!Number.isInteger(qty)) throw new SaleError(`${name} is sold by the piece. Quantity must be a whole number`);
}

export async function createSale(pool: Pool, input: SaleInput) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Terminal must belong to the tenant. Incrementing the counter takes a row lock,
    // so two sales on one terminal can never get the same invoice number.
    const term = await client.query(
      `UPDATE terminals SET last_invoice_no = last_invoice_no + 1
       WHERE id = $1 AND tenant_id = $2
       RETURNING branch_id, last_invoice_no`,
      [input.terminalId, input.tenantId],
    );
    if (term.rowCount === 0) throw new SaleError('Unknown terminal for this tenant');
    const { branch_id: branchId, last_invoice_no: invoiceNo } = term.rows[0];

    const user = await client.query(
      `SELECT 1 FROM users WHERE id = $1 AND tenant_id = $2 AND active`,
      [input.cashierId, input.tenantId],
    );
    if (user.rowCount === 0) throw new SaleError('Unknown cashier');

    // Prices and VAT types ALWAYS come from the database, never from the client.
    const ids = [...new Set(input.items.map((i) => i.productId))];
    const prods = await client.query(
      `SELECT id, name, price_centavos, vat_type, unit, is_weighed FROM products
       WHERE tenant_id = $1 AND active AND id = ANY($2)`,
      [input.tenantId, ids],
    );
    const byId = new Map<string, any>(prods.rows.map((p: any) => [p.id, p]));

    const tax = await loadTenantTax(client, input.tenantId);
    const lines: (CartLine & { productId: string })[] = input.items.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw new SaleError(`Unknown product ${i.productId}`);
      checkQty(p.name, i.qty, p.is_weighed, p.unit);
      return {
        productId: i.productId,
        name: p.name,
        qty: i.qty,
        unitPriceCentavos: Number(p.price_centavos),
        vatType: applyTaxMode(p.vat_type as VatType, tax.taxable),
        seniorPwdEligible: true, // TODO: per-product eligibility flag
      };
    });

    const totals = computeSale(lines, { seniorPwd: !!input.seniorPwd });

    // Payments must cover the total. Any overpayment is change, taken from cash.
    const tendered = input.payments.reduce((s, p) => s + p.amountCentavos, 0);
    if (tendered < totals.total) throw new SaleError('Payment is less than the amount due');
    const change = tendered - totals.total;
    const payments = input.payments.map((p) => ({ ...p }));
    if (change > 0) {
      const cash = payments.find((p) => p.method === 'cash' && p.amountCentavos >= change);
      if (!cash) throw new SaleError('Overpayment is only allowed with cash');
      cash.amountCentavos -= change;
    }

    const sale = await client.query(
      `INSERT INTO sales (tenant_id, branch_id, terminal_id, cashier_id, invoice_no,
         vatable_sales_centavos, vat_exempt_sales_centavos, zero_rated_sales_centavos,
         vat_amount_centavos, discount_total_centavos, total_centavos, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, clock_timestamp()) RETURNING id, created_at`,
      [input.tenantId, branchId, input.terminalId, input.cashierId, invoiceNo,
       totals.vatableSales, totals.vatExemptSales, totals.zeroRatedSales,
       totals.vatAmount, totals.discountTotal, totals.total],
    );
    const saleId: string = sale.rows[0].id;

    for (const l of lines) {
      await client.query(
        `INSERT INTO sale_items (sale_id, product_id, name_snapshot, qty,
           unit_price_centavos, vat_type, line_total_centavos)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [saleId, l.productId, l.name, l.qty, l.unitPriceCentavos, l.vatType, lineGross(l)],
      );
      await client.query(
        `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change,
           reason, ref_id, created_by)
         VALUES ($1,$2,$3,$4,'sale',$5,$6)`,
        [input.tenantId, branchId, l.productId, -l.qty, saleId, input.cashierId],
      );
    }

    if (input.seniorPwd && totals.discountTotal > 0) {
      await client.query(
        `INSERT INTO sale_discounts (sale_id, kind, amount_centavos, customer_name, customer_id_no)
         VALUES ($1,$2,$3,$4,$5)`,
        [saleId, input.seniorPwd.kind, totals.discountTotal,
         input.seniorPwd.customerName, input.seniorPwd.idNo],
      );
    }

    for (const p of payments) {
      await client.query(
        `INSERT INTO payments (sale_id, method, amount_centavos, reference) VALUES ($1,$2,$3,$4)`,
        [saleId, p.method, p.amountCentavos, p.reference ?? null],
      );
    }

    await client.query(
      `INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'sale.create',$3)`,
      [input.tenantId, input.cashierId, JSON.stringify({ saleId, invoiceNo, total: totals.total })],
    );

    await client.query('COMMIT');
    return { saleId, invoiceNo: Number(invoiceNo), totals, changeCentavos: change };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
