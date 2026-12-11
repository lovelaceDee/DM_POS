import type { VatType } from './tax.js';

// Each store runs in one of two modes:
//   bir   : BIR-style invoices. VAT is computed only if the store is also VAT-registered.
//   basic : for stores not yet BIR-registered. No VAT, no TIN, plain sales slip.
export type Mode = 'bir' | 'basic';
export interface TenantTax { mode: Mode; taxable: boolean }

export async function loadTenantTax(db: { query: (...a: any[]) => Promise<any> }, tenantId: string): Promise<TenantTax> {
  const r = (await db.query(`SELECT compliance_mode, vat_registered FROM tenants WHERE id = $1`, [tenantId])).rows[0];
  const mode: Mode = r?.compliance_mode === 'basic' ? 'basic' : 'bir';
  return { mode, taxable: mode === 'bir' && !!r?.vat_registered };
}

// When VAT does not apply, every line is treated as a plain (non-VAT) sale.
export const applyTaxMode = (v: VatType, taxable: boolean): VatType => (taxable ? v : 'vat_exempt');
