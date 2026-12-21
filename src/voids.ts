import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { SaleError } from './sales.js';

export const VoidInput = z.object({
  tenantId: z.string().uuid(),
  saleId: z.string().uuid(),
  approvedBy: z.string().uuid(),   // must be a manager or owner
  reason: z.string().trim().min(3),
});
export type VoidInput = z.infer<typeof VoidInput>;

// A void never edits or deletes the sale. It adds a void record, reverses stock
// with new ledger rows, and flags the sale as voided. All in one transaction.
export async function voidSale(pool: Pool, input: VoidInput) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // FOR UPDATE locks the sale, so two simultaneous voids cannot both succeed.
    const sale = await client.query(
      `SELECT id, branch_id, terminal_id, status, invoice_no FROM sales
       WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [input.saleId, input.tenantId]);
    if (sale.rowCount === 0) throw new SaleError('Unknown sale');
    if (sale.rows[0].status === 'voided') throw new SaleError('Sale is already voided');
    // A sale that already has refunds cannot be voided: the refunds would be counted twice.
    if ((await client.query(`SELECT 1 FROM refunds WHERE sale_id = $1 LIMIT 1`, [input.saleId])).rowCount)
      throw new SaleError('This sale already has refunds, so it cannot be voided');

    const approver = await client.query(
      `SELECT role FROM users WHERE id = $1 AND tenant_id = $2 AND active`,
      [input.approvedBy, input.tenantId]);
    if (approver.rowCount === 0 || !['manager', 'owner'].includes(approver.rows[0].role)) {
      throw new SaleError('A void must be approved by a manager or owner');
    }

    // Take the terminal lock so a void cannot slip into the middle of an end-of-day close, then stamp it at this moment.
    await client.query(`SELECT 1 FROM terminals WHERE id = $1 FOR UPDATE`, [sale.rows[0].terminal_id]);
    await client.query(
      `INSERT INTO voids (sale_id, approved_by, reason, created_at) VALUES ($1,$2,$3, clock_timestamp())`,
      [input.saleId, input.approvedBy, input.reason]);
    await client.query(`UPDATE sales SET status = 'voided' WHERE id = $1`, [input.saleId]);

    const items = await client.query(`SELECT product_id, qty FROM sale_items WHERE sale_id = $1`, [input.saleId]);
    for (const it of items.rows) {
      await client.query(
        `INSERT INTO stock_movements (tenant_id, branch_id, product_id, qty_change, reason, ref_id, created_by)
         VALUES ($1,$2,$3,$4,'void',$5,$6)`,
        [input.tenantId, sale.rows[0].branch_id, it.product_id, it.qty, input.saleId, input.approvedBy]);
    }

    await client.query(
      `INSERT INTO audit_log (tenant_id, user_id, action, detail) VALUES ($1,$2,'sale.void',$3)`,
      [input.tenantId, input.approvedBy,
       JSON.stringify({ saleId: input.saleId, invoiceNo: Number(sale.rows[0].invoice_no), reason: input.reason })]);

    await client.query('COMMIT');
    return { saleId: input.saleId, invoiceNo: Number(sale.rows[0].invoice_no), status: 'voided' };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export function registerVoids(app: FastifyInstance, pool: Pool) {
  // TODO: authentication. approvedBy should come from the logged-in manager, not the request body.
  app.post('/sales/:id/void', async (req) => {
    const { id } = req.params as { id: string };
    return voidSale(pool, VoidInput.parse({ ...(req.body as object), saleId: id }));
  });
}
