import Decimal from 'decimal.js';

// ============================================================
// THE VAT REGIME OF A LINE, AS ITS AUTHOR STATES IT (#1511 · MNE-001-1305, #1531)
//
// A 0 % act (LIVA arts. 2o.-A and 29), an exempt one (arts. 9o., 15, 20 and
// 25) and one not subject to the tax (art. 4o.-A) all carry zero tax, and the
// law treats them apart: only the first counts as taxed in the proportion of
// art. 5o. fr. V inc. c, and the CFDI writes each its own way (c_ObjetoImp,
// TipoFactor). So a line states its regime and nothing deduces it from a zero.
// Bills (migration 388) and sales (423) share the words; `sale-line-vat.ts`
// holds the rule a sale is captured under.
// ============================================================

/** The regimes a line captured by hand can state (#1511; LIVA art. 32 fr. VIII for the DIOT). */
export const VAT_REGIMES = ['16', '8', '0', 'exento', 'no_objeto'] as const;
export type VatRegime = (typeof VAT_REGIMES)[number];

/** What the factor column of `invoice_lines` holds: the values of the one of `bill_lines` that a sale takes. */
export type SaleLineFactor = 'tasa' | 'exento' | 'no_objeto';

/** Whether a line says exempt the way it did before it had a factor column. */
export const saysExempt = (taxCode: string | null | undefined): boolean => (taxCode ?? '').trim().toLowerCase() === 'exento';

/**
 * What a stored sale line says of its VAT. The column first; a line written
 * before it says it through its exempt tax code or a rate above zero. Null:
 * it did not say.
 */
export function factorOfSaleLine(
  line: { tipo_factor: string | null; tax_code: string | null; tax_rate: string | null }
): SaleLineFactor | null {
  if (line.tipo_factor !== null) return line.tipo_factor as SaleLineFactor;
  if (saysExempt(line.tax_code)) return 'exento';
  return line.tax_rate !== null && !new Decimal(line.tax_rate).isZero() ? 'tasa' : null;
}
