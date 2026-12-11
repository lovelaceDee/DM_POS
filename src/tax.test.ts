import { describe, it, expect } from 'vitest';
import { computeSale, netOfVat } from './tax';

describe('VAT', () => {
  it('splits a P112.00 vatable item into P100 sales + P12 VAT', () => {
    const r = computeSale([{ name: 'Bread', qty: 1, unitPriceCentavos: 11200, vatType: 'vatable' }]);
    expect(r).toEqual({
      vatableSales: 10000, vatAmount: 1200, vatExemptSales: 0,
      zeroRatedSales: 0, discountTotal: 0, total: 11200,
    });
  });

  it('handles VAT-exempt and zero-rated lines without VAT', () => {
    const r = computeSale([
      { name: 'Rice', qty: 2, unitPriceCentavos: 5000, vatType: 'vat_exempt' },
      { name: 'Export item', qty: 1, unitPriceCentavos: 3000, vatType: 'zero_rated' },
    ]);
    expect(r.vatAmount).toBe(0);
    expect(r.vatExemptSales).toBe(10000);
    expect(r.zeroRatedSales).toBe(3000);
    expect(r.total).toBe(13000);
  });

  it('weighed items multiply fractional qty and round to centavo', () => {
    const r = computeSale([{ name: 'Pork', qty: 0.753, unitPriceCentavos: 28000, vatType: 'vat_exempt' }]);
    expect(r.total).toBe(21084);
  });

  it('total always equals the sum of its parts', () => {
    const r = computeSale([
      { name: 'A', qty: 3, unitPriceCentavos: 1999, vatType: 'vatable' },
      { name: 'B', qty: 1, unitPriceCentavos: 3333, vatType: 'vatable' },
    ]);
    expect(r.vatableSales + r.vatAmount).toBe(3 * 1999 + 3333);
  });

  it('netOfVat rounds half-up to the centavo', () => {
    expect(netOfVat(112)).toBe(100);
    expect(netOfVat(1)).toBe(1);
  });
});

describe('Senior/PWD', () => {
  it('removes VAT then gives 20% off: P112 -> P80 due', () => {
    const r = computeSale(
      [{ name: 'Meds', qty: 1, unitPriceCentavos: 11200, vatType: 'vatable', seniorPwdEligible: true }],
      { seniorPwd: true },
    );
    expect(r.vatExemptSales).toBe(10000);
    expect(r.discountTotal).toBe(2000);
    expect(r.vatAmount).toBe(0);
    expect(r.total).toBe(8000);
  });

  it('only discounts eligible lines', () => {
    const r = computeSale(
      [
        { name: 'Meds', qty: 1, unitPriceCentavos: 11200, vatType: 'vatable', seniorPwdEligible: true },
        { name: 'Soda', qty: 1, unitPriceCentavos: 11200, vatType: 'vatable' },
      ],
      { seniorPwd: true },
    );
    expect(r.total).toBe(8000 + 11200);
    expect(r.vatAmount).toBe(1200);
  });

  it('ignores eligibility when no Senior/PWD ID was presented', () => {
    const r = computeSale(
      [{ name: 'Meds', qty: 1, unitPriceCentavos: 11200, vatType: 'vatable', seniorPwdEligible: true }],
    );
    expect(r.total).toBe(11200);
  });
});
