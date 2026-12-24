import Decimal from 'decimal.js';
import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { entityUsesCashBasisIva } from '../accounting/iva-cash-basis.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { VAT_STANDARD_RATE_KEY } from '../fiscal/asset-sales.js';
import { saleSources, treatmentOfSales } from '../fiscal/sale-sources.js';
import { VAT_REGIMES, factorOfSaleLine, saysExempt, type SaleLineFactor } from '../fiscal/vat-regime.js';
import { saleBorderRate, type BorderRegionDeclaration } from '../jurisdiction/border-region.js';
import { LegalParameterUnavailableError, findLegalParameterAt, legalParameterAt, notInForce } from '../jurisdiction/legal-parameters.js';
import { EXCESS_FROM_SALE, splitAdvance } from '../payments/customer-advance.js';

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
// A draft can be older than the rule, so issuing asks again
// (`requireDraftVat`, MNE-001-1380).
//
// A stored NULL is «it did not say»: the lines written before migration 425,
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

/**
 * MNE-001-1380 (#1534) · Refuses to issue a draft with a line that does not say
 * its VAT, or says a rate that is not in force on the invoice's date: one
 * captured before the rule above. It names every such line and the command,
 * because issuing posts the VAT and the CFDI could not state it. A line with
 * its rate, or the exempt tax code, said it before there was a column.
 */
export async function requireDraftVat(
  client: pg.PoolClient, entityId: string, invoice: { number: string; date: string },
  lines: ReadonlyArray<{ line_number: number; tipo_factor?: string | null; tax_code?: string | null; tax_rate?: string | null }>
): Promise<void> {
  if (!(await entityUsesCashBasisIva(client, entityId))) return;
  const read = lines.map((l) => {
    const rate = l.tax_rate ?? null;
    return { line: l.line_number, rate, factor: factorOfSaleLine({ tipo_factor: l.tipo_factor ?? null, tax_code: l.tax_code ?? null, tax_rate: rate }) };
  });
  if (read.every((l) => l.factor === 'exento' || l.factor === 'no_objeto')) return;
  const { rates } = await ratesInForce(client, entityId, invoice.date);
  const unsaid = read.filter((l) => l.factor === null).map((l) => String(l.line));
  const offRate = read
    .filter((l) => l.factor === 'tasa' && !rates.some((r) => new Decimal(l.rate ?? 0).equals(r)))
    .map((l) => `${l.line} (${new Decimal(l.rate ?? 0).toString()} %)`);
  if (unsaid.length + offRate.length === 0) return;
  throw new ValidationError({
    key: 'error.VALIDATION_ERROR.invoice.issue_line_vat',
    params: {
      invoice: invoice.number, date: invoice.date, allowed: rates.map((r) => `vat=${r}`).join(', '),
      unsaid: unsaid.join(', '), hasUnsaid: unsaid.length > 0 ? 'yes' : 'no',
      offRate: offRate.join(', '), hasOffRate: offRate.length > 0 ? 'yes' : 'no',
    },
  }, 'vat_regime');
}

/** The regimes an issued line with no tax can be stated in. */
const UNTAXED_REGIMES = ['0', 'exento', 'no_objeto'] as const;

/** What an issued line said of its VAT before, and what it says now. */
export interface SaleLineVatSet {
  invoiceNumber: string;
  line: number;
  /** One of `VAT_REGIMES`, or null: it did not say. */
  before: string | null;
  after: (typeof UNTAXED_REGIMES)[number];
}

/**
 * MNE-001-1306 (#1534) · Says the VAT regime of one line, with no tax, of an
 * invoice already issued. The three regimes carry the same zero, so neither
 * the amounts nor the entry move and any period takes it; the IVA paper reads
 * it. Audited with its reason, like `setBillLineIvaCredit`. Refused by key: a
 * line with tax (its rate says it), a draft (`invoice edit` does it), a sale
 * whose CFDI the books hold (that CFDI says it) and changing what a line
 * already states under a stamped CFDI, which would contradict it.
 */
export async function setSaleLineVat(
  scope: { entityId: string; userId: string }, invoiceId: string, lineNumber: number, regime: string, reason: string
): Promise<SaleLineVatSet> {
  const refuse = (key: 'reason' | 'unknown' | 'draft' | 'taxed' | 'from_cfdi' | 'stamped', params: Record<string, string | number>): ValidationError =>
    new ValidationError({ key: `error.VALIDATION_ERROR.invoice.line_vat_${key}`, params }, key === 'reason' ? 'reason' : 'vat_regime');
  const after = UNTAXED_REGIMES.find((r) => r === regime.trim());
  if (!after) throw refuse('unknown', { value: regime, allowed: UNTAXED_REGIMES.join(', ') });
  const why = reason.trim();
  if (why === '') throw refuse('reason', { line: lineNumber });

  return withTransaction(async (client) => {
    const { rows: [line] } = await client.query<{
      id: string; invoice_number: string; status: string; stamped: boolean;
      tipo_factor: string | null; tax_code: string | null; tax_rate: string | null; tax_amount: string;
    }>(
      `SELECT il.id, i.invoice_number, i.status, i.cfdi_status = 'stamped' AS stamped,
              il.tipo_factor, il.tax_code, il.tax_rate::text, il.tax_amount::text
         FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
        WHERE i.id = $1 AND i.entity_id = $2 AND il.line_number = $3 AND i.status NOT IN ('void', 'cancelled')
        FOR UPDATE OF il`,
      [invoiceId, scope.entityId, lineNumber]
    );
    if (!line) throw new NotFoundError('Invoice line', `${invoiceId} line ${lineNumber}`);
    const named = { invoice: line.invoice_number, line: lineNumber };
    if (!(await entityUsesCashBasisIva(client, scope.entityId))) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.invoice.vat_regime_not_mexican', params: { line: lineNumber } }, 'vat_regime');
    }
    if (line.status === 'draft') throw refuse('draft', named);
    const factor = factorOfSaleLine(line);
    const before = factor === 'tasa' ? new Decimal(line.tax_rate ?? 0).toString() : factor;
    if (!new Decimal(line.tax_amount).isZero() || (factor === 'tasa' && before !== '0')) {
      throw refuse('taxed', { ...named, rate: before ?? '-', tax: new Decimal(line.tax_amount).toFixed(2) });
    }
    if ((await saleSources(client, scope.entityId, [invoiceId])).get(invoiceId)?.fromCfdi) throw refuse('from_cfdi', named);
    if (line.stamped && before !== null && before !== after) throw refuse('stamped', { ...named, before, after });

    const next = after === '0' ? { tipo_factor: 'tasa', tax_rate: '0' } : { tipo_factor: after, tax_rate: null };
    const updated = await client.query(
      `UPDATE invoice_lines il SET tipo_factor = $3, tax_rate = $4
         FROM invoices i
        WHERE il.id = $1 AND i.id = il.invoice_id AND i.entity_id = $2 AND il.tax_amount = 0
          AND i.status NOT IN ('draft', 'void', 'cancelled')`,
      [line.id, scope.entityId, next.tipo_factor, next.tax_rate]
    );
    if (updated.rowCount !== 1) throw new ConflictError(`Invoice ${line.invoice_number} line ${lineNumber} changed while it was being set; nothing was written.`);
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, scope.entityId),
      legalEntityId: scope.entityId,
      userId: scope.userId,
      action: 'update',
      entityType: 'invoice_lines',
      entityId: line.id,
      oldValues: { tipo_factor: line.tipo_factor, tax_rate: line.tax_rate },
      newValues: next,
      reason: why,
    });
    await excessFollowsSale(client, scope, invoiceId, why);
    return { invoiceNumber: line.invoice_number, line: lineNumber, before, after };
  });
}

/**
 * MNE-001-1380 (#1534) · The cash collected above a sale is an advance at the
 * sale's own treatment (MNE-001-462, LIVA art. 1o.-B), so what a receipt took
 * from it is said again with it. Only what the receipt took: the note of its
 * entry is what tells that from a rate a person stated. Neither treatment
 * carries VAT, so no amount and no entry moves; while another line decides it
 * and has not said its regime, nothing does.
 */
async function excessFollowsSale(
  client: pg.PoolClient, scope: { entityId: string; userId: string }, invoiceId: string, reason: string
): Promise<void> {
  const sale = await treatmentOfSales(client, scope.entityId, [invoiceId]);
  if (sale.unstated.length > 0 || sale.treatment === '16' || sale.treatment === '8') return;
  const next = splitAdvance('0', sale.treatment);
  const { rows } = await client.query<{ id: string; factor: string; rate: string | null }>(
    `SELECT cp.id, cp.advance_factor_type AS factor, cp.advance_tax_rate::text AS rate
       FROM customer_payments cp
       JOIN journal_entries je ON je.id = cp.journal_entry_id AND je.entity_id = cp.entity_id
      WHERE cp.entity_id = $1 AND cp.advance_iva_amount = 0 AND strpos(je.description, $3) > 0
        AND EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.payment_id = cp.id AND pa.invoice_id = $2)
        AND (cp.advance_factor_type, cp.advance_tax_rate) IS DISTINCT FROM ($4::varchar, $5::numeric)
      ORDER BY cp.payment_number
      FOR UPDATE OF cp`,
    [scope.entityId, invoiceId, EXCESS_FROM_SALE, next.factorType, next.taxRate]
  );
  for (const receipt of rows) {
    const updated = await client.query(
      `UPDATE customer_payments SET advance_factor_type = $3, advance_tax_rate = $4
        WHERE id = $1 AND entity_id = $2 AND advance_iva_amount = 0`,
      [receipt.id, scope.entityId, next.factorType, next.taxRate]
    );
    if (updated.rowCount !== 1) throw new ConflictError(`Receipt ${receipt.id} changed while its advance was being set; nothing was written.`);
    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, scope.entityId),
      legalEntityId: scope.entityId,
      userId: scope.userId,
      action: 'update',
      entityType: 'customer_payments',
      entityId: receipt.id,
      oldValues: { advance_factor_type: receipt.factor, advance_tax_rate: receipt.rate },
      newValues: { advance_factor_type: next.factorType, advance_tax_rate: next.taxRate },
      reason,
    });
  }
}
