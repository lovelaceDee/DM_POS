// Tax & discount engine. All money is integer centavos. No floats for money.
// NOTE: Rules below reflect general understanding of PH VAT and the Senior/PWD
// 20% discount. Have an accountant/BIR confirm before production use.

export type VatType = 'vatable' | 'vat_exempt' | 'zero_rated';

export interface CartLine {
  name: string;
  qty: number;                 // may be fractional (weighed items)
  unitPriceCentavos: number;   // VAT-inclusive selling price
  vatType: VatType;
  seniorPwdEligible?: boolean; // item qualifies for the Senior/PWD discount
}

export interface SaleOptions {
  seniorPwd?: boolean;         // customer presented a valid Senior/PWD ID
}

export interface SaleTotals {
  vatableSales: number;
  vatAmount: number;
  vatExemptSales: number;
  zeroRatedSales: number;
  discountTotal: number;
  total: number;               // amount due
}

export const VAT_RATE_PERCENT = 12;
export const SENIOR_PWD_DISCOUNT_PERCENT = 20;

const round = (n: number) => Math.round(n);

// VAT-inclusive gross -> net of VAT (integer centavos, half-up)
export function netOfVat(gross: number): number {
  return round((gross * 100) / (100 + VAT_RATE_PERCENT));
}

export function lineGross(line: CartLine): number {
  if (line.qty <= 0) throw new Error('qty must be positive');
  if (!Number.isInteger(line.unitPriceCentavos) || line.unitPriceCentavos < 0) {
    throw new Error('unitPriceCentavos must be a non-negative integer');
  }
  return round(line.qty * line.unitPriceCentavos);
}

export function computeSale(lines: CartLine[], opts: SaleOptions = {}): SaleTotals {
  const t: SaleTotals = {
    vatableSales: 0, vatAmount: 0, vatExemptSales: 0,
    zeroRatedSales: 0, discountTotal: 0, total: 0,
  };

  for (const line of lines) {
    const gross = lineGross(line);
    const discounted = !!opts.seniorPwd && !!line.seniorPwdEligible;

    if (discounted) {
      // Senior/PWD: remove VAT first (if vatable), then 20% off the net price.
      // The sale becomes VAT-exempt; discount is shown separately.
      const net = line.vatType === 'vatable' ? netOfVat(gross) : gross;
      const discount = round((net * SENIOR_PWD_DISCOUNT_PERCENT) / 100);
      t.vatExemptSales += net;
      t.discountTotal += discount;
      continue;
    }

    if (line.vatType === 'vatable') {
      const net = netOfVat(gross);
      t.vatableSales += net;
      t.vatAmount += gross - net;
    } else if (line.vatType === 'vat_exempt') {
      t.vatExemptSales += gross;
    } else {
      t.zeroRatedSales += gross;
    }
  }

  t.total =
    t.vatableSales + t.vatAmount + t.vatExemptSales + t.zeroRatedSales - t.discountTotal;
  return t;
}
