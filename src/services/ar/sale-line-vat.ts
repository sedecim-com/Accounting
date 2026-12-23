import Decimal from 'decimal.js';
import type pg from 'pg';
import { ValidationError } from '../../utils/errors.js';
import { entityUsesCashBasisIva } from '../accounting/iva-cash-basis.js';
import { VAT_STANDARD_RATE_KEY } from '../fiscal/asset-sales.js';
import { VAT_REGIMES, saysExempt, type SaleLineFactor } from '../fiscal/vat-regime.js';
import { saleBorderRate, type BorderRegionDeclaration } from '../jurisdiction/border-region.js';
import { LegalParameterUnavailableError, findLegalParameterAt, legalParameterAt, notInForce } from '../jurisdiction/legal-parameters.js';

// ============================================================
// THE VAT OF A SALE LINE, STATED WHEN IT IS CAPTURED (MNE-001-1305, #1531)
//
// A line of a Mexican entity's invoice says one of four things: taxed, at
// 0 %, exempt or not subject (`vat-regime.ts` says why a zero does not). Its
// rate is one in force on the invoice's date: the general rate of LIVA art.
// 1o. and the one of the border decrees come from `legal_parameters`; 0 % is
// art. 2o.-A. SAT, c_TasaOCuota (4 Dec 2026), lists the same three for a VAT
// transfer: 0.000000, 0.080000 and 0.160000.
//
// `vatOfSaleLines` is the one rule for every writer that takes the line from
// a person: `invoice create`, `invoice edit` and POST /v1/invoices. The two
// that copy a document already issued say what they do at their own INSERT
// (opening-invoices.ts, issued-invoice-approval.ts).
//
// A stored NULL is «it did not say»: the lines written before migration 423,
// the ones born from a CFDI, whose regime the CFDI keeps, and the ones of an
// entity that keeps no Mexican books. Nothing is guessed from it.
// ============================================================

/** What a sale line's author typed of its VAT: `vat=`, or the rate, or the exempt tax code. */
export interface StatedSaleVat {
  vat_regime?: string | null;
  tax_rate?: string | number | null;
  tax_code?: string | null;
}

/** What the line stores. Null factor: an entity without Mexican books, where nothing changes. */
export interface SaleLineVat {
  tipo_factor: SaleLineFactor | null;
  /** Percent; null when exempt or not subject. */
  tax_rate: string | null;
}

const blank = (v: unknown): boolean => v === undefined || v === null || String(v).trim() === '';

function percent(raw: string | number): Decimal | null {
  try {
    const d = new Decimal(String(raw).trim());
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

/** LIVA art. 1o.: its rate on `date`, or a refusal by key that names the gap. */
async function generalRateAt(client: pg.PoolClient, date: string) {
  try {
    return await legalParameterAt('MX', VAT_STANDARD_RATE_KEY, date, client);
  } catch (err) {
    throw err instanceof LegalParameterUnavailableError ? notInForce(err) : err;
  }
}

/** The general rate and the border one of a sale on `date`, in percent, and why the border one is not there. */
async function ratesInForce(client: pg.PoolClient, entityId: string, date: string) {
  const { rows } = await client.query<{ region: BorderRegionDeclaration['region'] | null; since: string | null }>(
    `SELECT border_region AS region, to_char(border_region_from, 'YYYY-MM-DD') AS since FROM legal_entities WHERE id = $1`,
    [entityId]
  );
  const e = rows[0];
  const declared = e?.region && e.since ? { region: e.region, from: e.since } : null;
  const pct = (rate: string): string => new Decimal(rate).times(100).toString();
  const general = pct((await generalRateAt(client, date)).value);
  const border = await saleBorderRate(declared, date, (key, onDate) => findLegalParameterAt('MX', key, onDate, client));
  return { rates: [general, '0', ...(border.rate === null ? [] : [pct(border.rate)])], border };
}

/**
 * The factor and the rate each line of a sale stores, in order. Refuses by
 * key, before anything is written: a line that says neither a rate nor a
 * regime, one that says two that contradict each other, and a rate that is not
 * in force on `date` for this entity, naming the ones that are.
 */
export async function vatOfSaleLines(
  client: pg.PoolClient, entityId: string, date: string, lines: readonly StatedSaleVat[]
): Promise<SaleLineVat[]> {
  if (!(await entityUsesCashBasisIva(client, entityId))) {
    return lines.map((l, i) => {
      if (!blank(l.vat_regime)) {
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.invoice.vat_regime_not_mexican', params: { line: i + 1 } }, 'vat_regime');
      }
      return { tipo_factor: null, tax_rate: l.tax_rate ? String(l.tax_rate) : null };
    });
  }
  const { rates, border } = await ratesInForce(client, entityId, date);
  const allowed = rates.map((r) => `vat=${r}`).join(', ');

  return lines.map((l, i) => {
    const line = i + 1;
    const regime = blank(l.vat_regime) ? null : String(l.vat_regime).trim();
    if (regime !== null && !(VAT_REGIMES as readonly string[]).includes(regime)) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.bill.vat_regime_unknown', params: { line, value: regime, allowed: VAT_REGIMES.join(', ') },
      }, 'vat_regime');
    }
    const untaxed = regime === 'exento' || regime === 'no_objeto' ? regime : regime === null && saysExempt(l.tax_code) ? 'exento' : null;
    const typedRate = blank(l.tax_rate) ? null : String(l.tax_rate).trim();
    const contradicted = (other: string): ValidationError => new ValidationError({
      key: 'error.VALIDATION_ERROR.invoice.vat_contradicted', params: { line, regime: regime ?? 'exento', other },
    }, 'vat_regime');
    if (saysExempt(l.tax_code) && untaxed !== 'exento') throw contradicted('tax-code=exento');

    if (untaxed !== null) {
      if (typedRate !== null && !percent(typedRate)?.isZero()) throw contradicted(`tax-rate=${typedRate}`);
      return { tipo_factor: untaxed, tax_rate: null };
    }
    const stated = regime ?? typedRate;
    if (stated === null) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.invoice.vat_missing', params: { line, allowed } }, 'vat_regime');
    }
    const rate = percent(stated);
    if (regime !== null && typedRate !== null && (rate === null || !percent(typedRate)?.equals(rate))) throw contradicted(`tax-rate=${typedRate}`);
    const inForce = rate === null ? undefined : rates.find((r) => rate.equals(r));
    if (inForce === undefined) {
      // 8 % says why the entity has none; any other figure is no rate of the law.
      throw new ValidationError(rate?.equals(8) && border.rate === null
        ? { key: 'error.VALIDATION_ERROR.invoice.vat_border_rate', params: { line, date, allowed, why: border.why, from: border.from } }
        : { key: 'error.VALIDATION_ERROR.invoice.vat_rate_not_in_force', params: { line, value: stated, date, allowed } }, 'tax_rate');
    }
    return { tipo_factor: 'tasa', tax_rate: inForce };
  });
}
