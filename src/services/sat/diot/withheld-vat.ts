import Decimal from 'decimal.js';
import type pg from 'pg';
import { WITHHELD_VAT_CREDIT_MONTH_KEY } from '../../accounting/withheld-vat-parking.js';
import { ivaDelDesglose, sumarDesgloses, desgloseCero, DECIMALES_DIOT, type Desglose, type PoliticaBaseExenta } from './desglose.js';
import type { Hallazgo } from './hallazgos.js';
import type { HechoPagado, VendorUndoIvaMonth } from './hechos.js';
import type { DocumentoDelRenglon } from './modelo.js';

// ============================================================
// THE DIOT CREDITS THE WITHHELD VAT IN THE MONTH THE RETURN DOES (#1075, MNE-001-909, part 2)
//
// LIVA art. 32 fr. VIII asks each month for the payment, the withholding and
// the crediting of the VAT with each supplier, and art. 5o. fr. IV credits the
// withheld VAT in the return after its remittance. So the month of the payment
// declares the act, the VAT withheld (field 48) and as creditable only what
// was paid to the supplier; the month after declares the rest as creditable,
// when the record of filed returns says it was remitted.
//
// TWO LIMITS, BOTH SAID AS NOTICES. Section 3.3 of the instructivo (cited in
// sat-batch.ts) takes the creditable VAT of a rate only beside acts of that
// rate, so a supplier with none this month has no box for it: it is named, and
// the return credits it all the same. And only what the ledger PARKED moves
// (`withheldParked`): a payment posted before migration 410 was declared whole
// in its month, and a month already presented does not change by itself.
//
// MNE-001-1370 · What was withheld on an advance is field 48 of the month its cash left, and is
// credited with its bill once that month's recorded return covers it, by the paper's own reading.
//
// The remittance is the record's alone. The paper also takes a person's
// statement, on the one command that prints it; the DIOT has no such flag.
// ============================================================

const POLICY = WITHHELD_VAT_CREDIT_MONTH_KEY;
const zero = (d: Decimal): boolean => d.abs().lessThanOrEqualTo('0.005');
const money = (d: Decimal): string => d.toFixed(2);

export interface WithheldVatOfDiot {
  /** What the month credits of a document: its breakdown less the withheld VAT the ledger parked. */
  creditedOf: (h: HechoPagado, breakdown: Desglose) => Desglose;
  /** Adds what the month before withheld and the record says was remitted, supplier by supplier, and names what it could not add. */
  addRemitted: (documentsOf: (vendorId: string) => DocumentoDelRenglon[] | undefined) => Hallazgo[];
}

const RATES = ['tasa16', 'tasa8'] as const;
/** The layout takes creditable VAT only beside acts that round to a whole unit or more. */
const hasActs = (acts: Desglose, rate: (typeof RATES)[number]): boolean => new Decimal(acts[rate].base).greaterThan('0.50');

/**
 * One month's reading. With `retiredAnswer` the row still says `payment_month` (MNE-001-1307): the DIOT names once
 * the months whose IVA the ledger credited with its payment, which stay declared whole, as they were.
 */
export async function withheldVatOfDiot(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  period: { year: number; month: number },
  undoMonth: VendorUndoIvaMonth,
  exemptBase: PoliticaBaseExenta,
  retiredAnswer: boolean,
  facts: readonly HechoPagado[]
): Promise<WithheldVatOfDiot> {
  // NOTE: imported when called: that module imports this folder's index, which exports the DIOT.
  const { advancesCredited, creditedEarly, creditedEarlyNotice, splitWithheld, withheldOfMonthBefore, withheldOnAdvancesOf } = await import('../../fiscal/withheld-vat-credit.js');
  const before = await withheldOfMonthBefore(client, scope, period, null, undoMonth, exemptBase);
  const advances = await advancesCredited(client, scope, period, facts, null, undoMonth);
  const month = `${period.year}-${String(period.month).padStart(2, '0')}`;
  const waiting: Array<{ bill: string; vat: Decimal }> = [];
  const early = retiredAnswer
    ? [{ codigo: 'DIOT-WITHHELD-VAT-CREDITED-EARLY', ...creditedEarlyNotice(await creditedEarly(client, scope.entityId, undoMonth)) }]
    : [];

  return {
    creditedOf: (h, breakdown) => {
      const held = new Decimal(h.withheldParked).minus(advances.creditedOf(h).parked);
      const { paid, withheld } = splitWithheld({ ivaPagado: h.ivaPagado, ivaRetenido: held.toFixed(DECIMALES_DIOT) }, breakdown);
      const ofAdvances = withheldOnAdvancesOf(h).parked.minus(advances.creditedOf(h).parked);
      const vat = new Decimal(ivaDelDesglose(withheld)).minus(ofAdvances);
      if (vat.greaterThan(0)) waiting.push({ bill: h.billNumber, vat });
      return paid;
    },
    addRemitted: (documentsOf) => {
      const findings: Hallazgo[] = [...early];
      const total = (list: ReadonlyArray<{ vat: Decimal }>): Decimal => list.reduce((s, x) => s.plus(x.vat), new Decimal(0));
      const names = (list: ReadonlyArray<{ bill: string }>): string => [...new Set(list.map((x) => x.bill))].join(', ');
      if (waiting.length > 0) {
        findings.push({
          codigo: 'DIOT-WITHHELD-VAT-WAITS', severidad: 'aviso', politica: POLICY,
          mensaje: { key: 'diot.finding.withheld_vat_waits', params: { amount: money(total(waiting)), bills: names(waiting), month } },
        });
      }
      for (const w of advances.waiting.filter((x) => !zero(x.parked))) {
        findings.push({
          codigo: 'DIOT-WITHHELD-VAT-WAITS', severidad: 'aviso', politica: POLICY,
          mensaje: { key: 'diot.finding.withheld_vat_advance_waits', params: { amount: money(w.parked), bills: w.bills.join(', '), period: w.period, month } },
        });
      }
      const credited: Array<{ bill: string; vat: Decimal }> = [];
      const withoutActs: Array<{ bill: string; vat: Decimal }> = [];
      for (const b of before.parked) {
        const documents = documentsOf(b.vendorId);
        const acts = (documents ?? []).reduce((acc, d) => sumarDesgloses(acc, d.desglose), desgloseCero());
        const added = desgloseCero();
        for (const rate of RATES) {
          const vat = new Decimal(b.breakdown[rate].iva);
          if (vat.isZero()) continue;
          if (documents && hasActs(acts, rate)) {
            added[rate] = { base: added[rate].base, iva: vat.toFixed(DECIMALES_DIOT) };
            credited.push({ bill: b.documentNumber, vat });
          } else {
            withoutActs.push({ bill: b.documentNumber, vat });
          }
        }
        const vat = ivaDelDesglose(added);
        if (!documents || new Decimal(vat).isZero()) continue;
        documents.push({
          billId: b.documentId, billNumber: b.documentNumber, metodo: b.method.metodo, origenDelMetodo: b.method.origin,
          ivaPagado: vat, ivaRetenido: '0.0000', desglose: added,
        });
      }
      const common = { period: before.period, acknowledgement: before.record ?? '' };
      if (credited.length > 0) {
        findings.push({
          codigo: 'DIOT-WITHHELD-VAT-CREDITED', severidad: 'aviso', politica: POLICY,
          mensaje: { key: 'diot.finding.withheld_vat_credited', params: { ...common, amount: money(total(credited)), bills: names(credited) } },
        });
      }
      if (withoutActs.length > 0) {
        findings.push({
          codigo: 'DIOT-WITHHELD-VAT-NOT-DECLARED', severidad: 'aviso', politica: POLICY,
          mensaje: { key: 'diot.finding.withheld_vat_without_acts', params: { ...common, amount: money(total(withoutActs)), bills: names(withoutActs) } },
        });
      }
      if (!zero(before.parkedNotRemitted)) {
        findings.push({
          codigo: 'DIOT-WITHHELD-VAT-NOT-DECLARED', severidad: 'aviso', politica: POLICY,
          mensaje: { key: 'diot.finding.withheld_vat_not_remitted', params: { ...common, amount: money(before.parkedNotRemitted), month } },
        });
      }
      return findings;
    },
  };
}
