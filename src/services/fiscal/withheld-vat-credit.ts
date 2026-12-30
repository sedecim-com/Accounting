import Decimal from 'decimal.js';
import type pg from 'pg';
import { ValidationError } from '../../utils/errors.js';
import {
  parkedVatMovement, readWithheldVatCreditMonth, WITHHELD_VAT_CREDIT_MONTH_KEY, type WithheldVatCreditMonthAnswer,
} from '../accounting/withheld-vat-parking.js';
import {
  APPLICATION_CREDIT_DATE, desglosarDocumento, desgloseCero, hechosDelMes, ivaDelDesglose, sumarDesgloses,
  type Desglose, type Hallazgo, type HechoPagado, type PoliticaBaseExenta, type VendorUndoIvaMonth,
} from '../sat/diot/index.js';
import { entityScope } from '../../database/scope.js';
import { filedResultsOf, withholdingsRemittedIn, type FiledResult, type WithholdingsRemitted } from './filed-returns.js';
import { roundToWhole, toCents } from './whole-units.js';

// ============================================================
// THE IVA WITHHELD TO A VENDOR IS CREDITED AFTER ITS REMITTANCE (#1075, MNE-001-909)
//
// LIVA art. 5o. fr. IV, as src/ai/docs/payables.md carries it from the official
// text: the IVA withheld under art. 1o.-A and remitted may be credited in the
// monthly return following the one in which the withholding was remitted. The
// withholding is made when the price is paid, on what is paid (art. 1o.-A), so
// the DIOT's facts already carry it by month (`HechoPagado.ivaRetenido`).
//
// So the paper of a month credits what was paid to the vendor and leaves the
// withheld part of each fact out.
//
// THAT PART BELONGS TO ONE PAPER, AND THE LAW SAYS WHICH. What is withheld in
// month M is remitted with the return of M (art. 1o.-A) and credited in the
// monthly return that follows it (art. 5o. fr. IV): M+1's. So the paper of a
// month credits the IVA withheld in the month before, and only that month,
// once it was remitted; the amount is read from that month's facts, never
// typed. Stated twice, it is one statement and one credit; any other
// month is refused, naming the paper it belongs on. Without the statement the
// paper names what the month before withheld as not credited: remitted late,
// it is credited by generating this same paper again, for a complementary
// return. So the credit is never lost and never moves to a later paper, and
// the paper, which runs read-only and keeps no record, needs none.
//
// THE REMITTANCE IS READ FROM THE RECORD OF FILED RETURNS (part 2): the
// withholdings return in force of the month before (`filing record --form
// withholdings`, MNE-001-912). The credit is capped by the IVA it says was
// remitted, and what is left is named. A return paid in part does not say which
// tax its payment covered, so what is missing is taken from the IVA first:
// nothing is credited that may not have been remitted. The return is in whole
// units (CFF art. 20), so one that remits the month's IVA rounded remits it
// all. With nothing recorded, a person may still state the remittance with its
// acknowledgement, printed as typed: the system checks neither it nor the
// amount. The record outranks the statement: another acknowledgement for the
// same month is refused, naming the recorded one.
//
// An undo (a negative fact) is never held back: it leaves in its own month
// with the rest of the bill's IVA, so the paper never credits more than the ledger.
//
// `payment_month`, WHICH CREDITED IT WITH THE PAYMENT, IS RETIRED (MNE-001-1307,
// #1534): no text of the law allows it. An entity whose row still says it is
// read as every other, and `creditedEarly` names the months it credited too
// soon. What was posted and filed then is not touched, so what a month's return
// may have carried, recorded here or not, is not credited in the next one.
//
// WHAT WAS CREDITED EARLY IS READ FROM THE BOOKS, NOT FROM THE ANSWER: the
// application that released the IVA and parked none of it says so whatever the
// panel says now, and a payment of today never does. Only for a payment posted
// before the ledger parked anything does the answer have to tell, and
// `pending reopen` keeps it until a person gives another.
//
// TWO ACTS OF A PERSON RELEASE IT, and nothing else does. An amended return of
// the month whose result says that this IVA, and only it, was taken out (CFF
// art. 32; `earlyCreditTakenOut`): one amended for another reason says nothing
// of it, and a chain that can be read two ways holds the credit. Or the answer
// `after_remittance`, given again: that every month is settled. The paper that
// credits it then says which of the two it relied on.
//
// THE GENERAL RULE: NOTHING IS TAKEN AS SAID THAT THE RECORD ALSO EXPLAINS IN
// ANOTHER WAY. It holds for both sides, and where the two readings cannot be
// told apart the credit is held and the notice asks the person to answer the
// key. Of a return, a change that rounding alone may explain (`movedByRounding`:
// the record keeps no method of rounding, and two returns of a month may use
// different ones) says nothing. Of a payment, a zero that rounding parked may be
// of today or of the retired answer (`applicationsCreditedAtOnce`): what is
// proven of a month is proven by its own payments, whatever is undone later.
// ============================================================

// The key and its reader live with the ledger's side, which reads them too.
export { readWithheldVatCreditMonth, WITHHELD_VAT_CREDIT_MONTH_KEY, type WithheldVatCreditMonthAnswer };

/** A remittance a person states: the month the IVA was withheld in (YYYY-MM) and the acknowledgement of the return that remitted it. */
export interface WithheldVatRemittance {
  period: string;
  acknowledgement: string;
}

/** What the paper did with the IVA withheld to vendors. Amounts in four decimals. */
export interface WithheldVatCredit extends Omit<WithheldVatCreditMonthAnswer, 'retired'> {
  /** Withheld on what this month paid and left out of its creditable IVA. */
  awaitingRemittance: string;
  /**
   * The month before, credited in this paper: the acknowledgement, the amount, and where the remittance comes
   * from. `remitted` is the IVA the record says was remitted; null when a person stated it.
   */
  credited: Array<WithheldVatRemittance & { amount: string; origin: 'filed_returns' | 'stated'; remitted: string | null }>;
  /** What the month before withheld and this paper does not credit: no remittance, one that falls short, or credited already. */
  notCredited: Array<{ period: string; amount: string }>;
  /** Where the paper read the remittance of the month before, whatever it credited of it; null when nobody recorded or stated one. */
  remittance: { origin: 'filed_returns'; remitted: string } | { origin: 'stated' } | null;
}

const FIELD = 'withheldVatRemittances';
const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const q4 = (d: Decimal.Value): string => new Decimal(d).toFixed(4);
const month = (year: number, m: number): string => `${year}-${String(m).padStart(2, '0')}`;

/** The month after `period` (YYYY-MM), or before it. */
function shifted(period: string, by: 1 | -1): string {
  const at = Number(period.slice(0, 4)) * 12 + Number(period.slice(5)) - 1 + by;
  return month(Math.floor(at / 12), (at % 12) + 1);
}

/**
 * What a person stated on a paper, or the refusal that names what is at fault:
 * the remittance of the month before the paper's, or nothing. The same
 * statement repeated is one; a month that is not the one before is refused,
 * naming the paper it belongs on; two acknowledgements for the month are not
 * one statement.
 */
export function checkedRemittance(
  raw: readonly WithheldVatRemittance[] | undefined,
  paper: { year: number; month: number }
): WithheldVatRemittance | null {
  const list = (raw ?? []).map((r) => ({ period: r.period.trim(), acknowledgement: r.acknowledgement.trim() }));
  if (list.length === 0) return null;
  const own = month(paper.year, paper.month);
  for (const r of list) {
    const invalid = new ValidationError(
      { key: 'filing.workpaper.withheld_vat.remittance_invalid', params: { value: `${r.period}:${r.acknowledgement}` } }, FIELD
    );
    if (!ISO_MONTH.test(r.period) || r.acknowledgement === '') throw invalid;
    if (r.period !== shifted(own, -1)) {
      throw new ValidationError(
        {
          key: 'filing.workpaper.withheld_vat.remittance_other_month',
          params: { period: r.period, belongs: shifted(r.period, 1), month: own, before: shifted(own, -1) },
        },
        FIELD
      );
    }
    if (r.acknowledgement !== list[0].acknowledgement) throw invalid;
  }
  return list[0];
}

/**
 * A fact's split by rate in two: what was paid to the vendor and what was
 * withheld, by rate in the proportion of each box's IVA. The bases stay with
 * the payment: the act was paid in its month, and only the IVA waits. The
 * withheld part is never more than the IVA the fact counted, and an undo has
 * none.
 */
export function splitWithheld(
  h: Pick<HechoPagado, 'ivaPagado' | 'ivaRetenido'>,
  breakdown: Desglose
): { paid: Desglose; withheld: Desglose } {
  const iva = new Decimal(ivaDelDesglose(breakdown));
  const part = Decimal.min(h.ivaRetenido, h.ivaPagado, iva);
  if (!part.greaterThan(0)) return { paid: breakdown, withheld: desgloseCero() };
  const paid = desgloseCero();
  const withheld = desgloseCero();
  const split = (c: { base: string; iva: string }): [{ base: string; iva: string }, { base: string; iva: string }] => {
    const held = q4(new Decimal(c.iva).times(part).dividedBy(iva));
    return [{ base: c.base, iva: q4(new Decimal(c.iva).minus(held)) }, { base: q4(0), iva: held }];
  };
  for (const k of ['tasa16', 'tasa8', 'tasa0', 'exento'] as const) [paid[k], withheld[k]] = split(breakdown[k]);
  for (const o of breakdown.otras) {
    const [p, w] = split(o);
    paid.otras.push({ etiqueta: o.etiqueta, ...p });
    withheld.otras.push({ etiqueta: o.etiqueta, ...w });
  }
  return { paid, withheld };
}

/** One bill's withheld IVA in a paper: held back in its own month, or credited in the one after. */
export interface WithheldOfBill {
  documentId: string;
  documentNumber: string;
  breakdown: Desglose;
}

/** The same, with what the DIOT needs to declare it with its supplier. */
export interface WithheldOfSupplier extends WithheldOfBill {
  vendorId: string;
  method: HechoPagado['metodo'];
}

/** The IVA a recorded remittance covers for sure: its IVA less whatever its payments left unpaid. */
function vatRemitted(r: WithholdingsRemitted): Decimal {
  const unpaid = Decimal.max(0, new Decimal(r.amountPayable).minus(r.amountPaid));
  return Decimal.max(0, new Decimal(r.withheldVatPayable).minus(unpaid));
}

/** The IVA of a split, rate by rate: the lines of the return it is part of. */
const byRate = (d: Desglose): Decimal[] => [d.tasa16, d.tasa8, d.tasa0, d.exento, ...d.otras].map((box) => new Decimal(box.iva));

/** `part` of the bills' `whole`, box by box on the cumulative, so the boxes add up to `part` exactly. */
function shareOf<B extends WithheldOfBill>(bills: readonly B[], part: Decimal, whole: Decimal): B[] {
  if (part.equals(whole)) return [...bills];
  let before = new Decimal(0);
  let given = new Decimal(0);
  const box = <C extends { base: string; iva: string }>(c: C): C => {
    before = before.plus(c.iva);
    const upTo = before.times(part).dividedBy(whole).toDecimalPlaces(4);
    const iva = q4(upTo.minus(given));
    given = upTo;
    return { ...c, iva };
  };
  return bills.map((b) => ({
    ...b,
    breakdown: {
      ...b.breakdown, tasa16: box(b.breakdown.tasa16), tasa8: box(b.breakdown.tasa8), tasa0: box(b.breakdown.tasa0),
      exento: box(b.breakdown.exento), otras: b.breakdown.otras.map(box),
    },
  }));
}

/** `IVA-WP-WITHHELD-VAT-AWAITS-REMITTANCE`: what this month's payments withheld, and how it is credited later. */
export function awaitingFinding(paper: { year: number; month: number }, bills: readonly WithheldOfBill[]): Hallazgo {
  const amount = bills.reduce((s, b) => s.plus(ivaDelDesglose(b.breakdown)), new Decimal(0));
  return {
    codigo: 'IVA-WP-WITHHELD-VAT-AWAITS-REMITTANCE',
    severidad: 'aviso',
    politica: WITHHELD_VAT_CREDIT_MONTH_KEY,
    mensaje: {
      key: 'filing.workpaper.withheld_vat.finding_awaiting',
      params: {
        amount: q4(amount), bills: bills.map((b) => b.documentNumber).join(', '),
        period: month(paper.year, paper.month), next: shifted(month(paper.year, paper.month), 1),
      },
    },
  };
}

/** One month whose books credited withheld IVA with its payment, and how much. */
export interface CreditedEarly {
  /** YYYY-MM */
  period: string;
  /** Two decimals. */
  amount: string;
}

/**
 * Of a `'withheld'` fact, the IVA withheld that its payments credited at once. What the books do not say counts only
 * while the panel keeps the retired answer, or another that is no option.
 */
function creditedAtOnce(h: HechoPagado, retiredAnswer: boolean): Decimal {
  const { proven = '0', unsaid = '0' } = h.creditedWithPayment ?? {};
  return Decimal.max(0, Decimal.min(new Decimal(proven).plus(retiredAnswer ? unsaid : 0), h.ivaRetenido, h.ivaPagado));
}

/**
 * The lines of an IVA return its result comes from: 16 % and 8 % charged and creditable, the IVA withheld by customers,
 * and four more for the rates the books could not name.
 */
const LINES_OF_A_RETURN = 9;

/**
 * The most units that two results of the same figures may be apart by their rounding alone: half a unit for each line
 * of the one rounded line by line, and another half for the one rounded once. With earlier balances in cents, which are
 * rounded apart from what was paid (`FiledResult.withinOneUnit`), half a unit more.
 */
const movedByRounding = (chain: readonly FiledResult[]): number =>
  Math.ceil((LINES_OF_A_RETURN + (chain.some((r) => r.withinOneUnit) ? 2 : 1)) / 2) - 1;

/**
 * MNE-001-1307 · Whether a month's chain of returns says that the one in force does not carry `early`, the IVA its
 * books credited with the payment. One amended return raised the result by that IVA and by nothing else: from the one
 * it replaces, and above every earlier one that may have carried it, or it only undid another amendment. And none
 * since may have put it back: each stayed above those by that IVA, and none fell by it from the highest since. Any
 * other chain can be read two ways, and says nothing.
 * NOTE: `early` is that IVA by rate, because each rate is a line of the return, rounded apart (CFF art. 20): each line
 * moves by its IVA rounded down or up and by no other figure.
 * NOTE: the record does not say how a return was rounded, line by line or only what it paid, and that is a panel key,
 * so two returns of one month may differ. An early credit within `movedByRounding` then says nothing, whichever way
 * the result moved, and a fall short of it by as much may have put it back.
 */
export function earlyCreditTakenOut(chain: readonly FiledResult[], early: readonly Decimal[]): boolean {
  const cents = early.map(toCents);
  const least = cents.reduce((sum, c) => sum.plus(c.floor()), new Decimal(0));
  const most = cents.reduce((sum, c) => sum.plus(c.ceil()), new Decimal(0));
  const rounding = movedByRounding(chain);
  if (least.lessThanOrEqualTo(rounding)) return false;
  let carried: Decimal | null = null; // The highest result of a return that may carry it.
  let without: Decimal | null = null; // The highest result since it was taken out; null while it may be carried.
  let previous = new Decimal(0);
  for (const r of chain) {
    const result = new Decimal(r.result);
    const change = result.minus(previous);
    const above = carried !== null && result.minus(carried).greaterThanOrEqualTo(least);
    if (without !== null) {
      without = Decimal.max(without, result);
      if (!above || without.minus(result).greaterThanOrEqualTo(least.minus(rounding))) without = null;
    } else if (above && change.greaterThanOrEqualTo(least) && change.lessThanOrEqualTo(most)) {
      without = result;
    }
    if (without === null) carried = Decimal.max(carried ?? result, result);
    previous = result;
  }
  return without !== null;
}

/**
 * MNE-001-1307 · The months in which the ledger credited the IVA withheld to
 * vendors with its payment, in order. By the facts of the papers, month by
 * month, so a month here is the month a paper counted it in. Asked only for an
 * entity whose row still says `payment_month`, or no option at all: one statement for the months
 * and one reading for each.
 */
export async function creditedEarly(
  client: pg.PoolClient,
  entityId: string,
  undoMonth: VendorUndoIvaMonth
): Promise<CreditedEarly[]> {
  const { rows } = await client.query<{ period: string }>(
    `SELECT DISTINCT to_char(d.day, 'YYYY-MM') COLLATE "C" AS period
       FROM bills b
      CROSS JOIN LATERAL (
        SELECT b.bill_date AS day
         UNION
        SELECT ${APPLICATION_CREDIT_DATE}
          FROM payment_applications pa
          JOIN vendor_payments vp ON vp.id = pa.payment_id AND vp.entity_id = $1
         WHERE pa.bill_id = b.id) d
      WHERE b.entity_id = $1 AND b.journal_entry_id IS NOT NULL AND d.day IS NOT NULL
        AND EXISTS (SELECT 1 FROM xml_documents x
                     WHERE lower(x.cfdi_uuid) = lower(b.cfdi_uuid) AND x.entity_id = b.entity_id AND x.total_iva_retenido > 0)
      ORDER BY 1`,
    [entityId]
  );
  const out: CreditedEarly[] = [];
  for (const { period } of rows) {
    const { hechos: facts } = await hechosDelMes(client, entityId, Number(period.slice(0, 4)), Number(period.slice(5)), undoMonth, 'withheld');
    const early = facts.reduce((sum, h) => sum.plus(creditedAtOnce(h, true)), new Decimal(0));
    if (early.greaterThanOrEqualTo('0.005')) out.push({ period, amount: early.toFixed(2) });
  }
  return out;
}

/** `2026-06 (1066.67), 2026-07 (1066.67)`. */
export const monthsText = (months: readonly CreditedEarly[]): string => months.map((m) => `${m.period} (${m.amount})`).join(', ');

/** The one notice of a paper about the retired answer, with every month it credited early. Each paper gives it its own code. */
export function creditedEarlyNotice(months: readonly CreditedEarly[], answer: string): Omit<Hallazgo, 'codigo'> {
  return {
    severidad: 'aviso',
    politica: WITHHELD_VAT_CREDIT_MONTH_KEY,
    mensaje: { key: 'filing.workpaper.withheld_vat.finding_credited_early', params: { answer, count: months.length, months: monthsText(months) } },
  };
}

export interface WithheldBefore {
  /** YYYY-MM, the month before the paper's. */
  period: string;
  /** The acknowledgement of its recorded remittance, or null. */
  record: string | null;
  /** What the month before withheld and was remitted, by rate: added to the paper's creditable IVA. */
  breakdown: Desglose;
  contributions: WithheldOfBill[];
  credited: WithheldVatCredit['credited'];
  notCredited: WithheldVatCredit['notCredited'];
  remittance: WithheldVatCredit['remittance'];
  /**
   * Of `contributions`, bill by bill, what the ledger parked on payment: the DIOT declared the rest whole in its month,
   * and the month's determination takes only this out of the parked account.
   */
  parked: WithheldOfSupplier[];
  /** Parked by the ledger and not credited, for want of a remittance or of all of it. */
  parkedNotRemitted: Decimal;
  findings: Hallazgo[];
}

/**
 * The IVA withheld in the month before the paper's, read from the same facts
 * that held it back there (`hechosDelMes`, narrowed to the bills whose CFDI
 * withheld IVA): credited up to what the record says was remitted, or whole
 * when a person states its remittance, and named otherwise. Two readings a
 * paper, bounded by entity and month; none per bill here.
 *
 * `answer`: what the panel says of the key, when the caller credits the whole
 * IVA (the IVA paper; the DIOT credits only what the ledger parked). What the
 * ledger credited with the payment is then left out until a person says it is
 * settled (MNE-001-1307): the return of that month may have carried it, and so
 * may one nobody recorded. One reading more, only for a month that has some.
 */
export async function withheldOfMonthBefore(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  paper: { year: number; month: number },
  stated: WithheldVatRemittance | null,
  undoMonth: VendorUndoIvaMonth,
  exemptBase: PoliticaBaseExenta,
  answer: Pick<WithheldVatCreditMonthAnswer, 'defined' | 'retired'> | null = null
): Promise<WithheldBefore> {
  const period = shifted(month(paper.year, paper.month), -1);
  const record = await withholdingsRemittedIn(entityScope(scope.tenantId, scope.entityId), period, client);
  if (record && stated && stated.acknowledgement !== record.acknowledgementNumber) {
    throw new ValidationError(
      {
        key: 'filing.workpaper.withheld_vat.remittance_recorded',
        params: { period, stated: stated.acknowledgement, recorded: record.acknowledgementNumber },
      },
      FIELD
    );
  }
  const out: WithheldBefore = {
    period, record: record?.acknowledgementNumber ?? null, breakdown: desgloseCero(), contributions: [], credited: [], notCredited: [],
    remittance: record ? { origin: 'filed_returns', remitted: q4(vatRemitted(record)) } : stated ? { origin: 'stated' } : null,
    parked: [], parkedNotRemitted: new Decimal(0), findings: [],
  };
  const { hechos: facts } = await hechosDelMes(
    client, scope.entityId, Number(period.slice(0, 4)), Number(period.slice(5)), undoMonth, 'withheld'
  );
  const bills: Array<WithheldOfSupplier & { vat: Decimal; parkedVat: Decimal; earlyVat: Decimal }> = [];
  const splitFindings: Hallazgo[] = [];
  for (const h of facts) {
    const r = desglosarDocumento({
      documentId: h.billId, documentNumber: h.billNumber, renglones: h.renglones, ivaCabecera: h.ivaCabecera,
      ivaPagado: h.ivaPagado, porcion: h.porcion, politicaBaseExenta: exemptBase,
    });
    const { withheld } = splitWithheld(h, r.desglose);
    const vat = new Decimal(ivaDelDesglose(withheld));
    if (vat.isZero()) continue;
    bills.push({
      documentId: h.billId, documentNumber: h.billNumber, breakdown: withheld, vendorId: h.vendorId, method: h.metodo,
      vat, parkedVat: Decimal.min(vat, h.withheldParked), earlyVat: Decimal.min(vat, creditedAtOnce(h, (answer?.retired ?? null) !== null)),
    });
    splitFindings.push(...r.hallazgos);
  }
  const amount = bills.reduce((s, b) => s.plus(ivaDelDesglose(b.breakdown)), new Decimal(0));
  const remitted = record ? vatRemitted(record) : null;
  const covered = remitted ? remitted.greaterThanOrEqualTo(roundToWhole(amount)) : stated !== null;
  const credit = covered ? amount : Decimal.min(amount, remitted ?? 0);
  const missing = amount.minus(credit);
  const early = answer ? bills.reduce((s, b) => s.plus(b.earlyVat), new Decimal(0)) : new Decimal(0);
  const chain = early.isZero() ? [] : await filedResultsOf(entityScope(scope.tenantId, scope.entityId), 'iva_monthly', period, client);
  const filed = chain.at(-1);
  const earlyBreakdown = chain.length === 0
    ? desgloseCero()
    : bills.flatMap((b) => shareOf([b], b.earlyVat, b.vat)).reduce((sum, b) => sumarDesgloses(sum, b.breakdown), desgloseCero());
  const amended = earlyCreditTakenOut(chain, byRate(earlyBreakdown));
  // Reopened or dismissed, the key has no answer: only one a person gives says that the months are settled.
  const answeredAgain = answer !== null && answer.defined && answer.retired === null;
  const mayHaveCarried = !early.isZero() && !amended && !answeredAgain;
  const finding = (suffix: string, key: WithheldFindingKey, figure: Decimal, of: ReadonlyArray<{ documentNumber: string }> = bills): Hallazgo => ({
    codigo: `IVA-WP-WITHHELD-VAT-${suffix}`,
    severidad: 'aviso',
    politica: WITHHELD_VAT_CREDIT_MONTH_KEY,
    mensaje: {
      key: `filing.workpaper.withheld_vat.${key}`,
      params: {
        amount: q4(figure), withheld: q4(amount), bills: of.map((b) => b.documentNumber).join(', '), period,
        month: month(paper.year, paper.month), acknowledgement: record?.acknowledgementNumber ?? stated?.acknowledgement ?? '',
        filed: filed ? 'yes' : 'no', carried: filed?.acknowledgementNumber ?? '', early: q4(early), rounding: `${movedByRounding(chain)}`, how: amended ? 'amended' : 'answered', remitted: q4(remitted ?? 0), vat: record?.withheldVatPayable ?? '', payable: record?.amountPayable ?? '', paid: record?.amountPaid ?? '',
      },
    },
  });
  if (bills.length === 0) {
    if (record && new Decimal(record.withheldVatPayable).greaterThan(0)) {
      out.findings.push(finding('NOTHING-WITHHELD', 'finding_recorded_nothing_withheld', amount));
    } else if (stated) {
      out.findings.push(finding('NOTHING-WITHHELD', 'finding_nothing_withheld', amount));
    }
    return out;
  }
  let already = new Decimal(0);
  let released = new Decimal(0);
  if (credit.greaterThan(0)) {
    for (const b of shareOf(bills, credit, amount)) {
      const whole = new Decimal(ivaDelDesglose(b.breakdown));
      // Of the bill's share, what its payments credited at once: left out, or released.
      const atOnce = whole.minus(whole.times(b.vat.minus(b.earlyVat)).dividedBy(b.vat).toDecimalPlaces(4));
      const now = mayHaveCarried ? whole.minus(atOnce) : whole;
      // Of the same share, what they parked: it comes out of the parked account, and the rest of `now` was in the creditable one.
      const parkedShare = Decimal.min(whole.times(b.parkedVat).dividedBy(b.vat).toDecimalPlaces(4), now);
      if (mayHaveCarried) already = already.plus(atOnce);
      else released = released.plus(atOnce);
      if (now.isZero()) continue;
      const [part] = shareOf([b], now, whole);
      out.contributions.push({ documentId: b.documentId, documentNumber: b.documentNumber, breakdown: part.breakdown });
      out.breakdown = sumarDesgloses(out.breakdown, part.breakdown);
      if (parkedShare.greaterThan(0)) out.parked.push(...shareOf([b], parkedShare, whole));
    }
    const credited = credit.minus(already);
    if (credited.greaterThan(0)) {
      out.credited.push({
        period, acknowledgement: record?.acknowledgementNumber ?? stated?.acknowledgement ?? '', amount: q4(credited),
        origin: record ? 'filed_returns' : 'stated', remitted: remitted ? q4(remitted) : null,
      });
      // The split of a credited bill is this paper's figure: what its lines could not say blocks here too.
      out.findings.push(...splitFindings, finding('CREDITED', record ? 'finding_credited_recorded' : 'finding_credited', credited));
    }
  }
  const creditedOnPayment = bills.filter((b) => !b.earlyVat.isZero());
  if (released.greaterThan(0)) out.findings.push(finding('EARLY-RELEASED', 'finding_early_released', released, creditedOnPayment));
  if (already.greaterThan(0)) {
    out.notCredited.push({ period, amount: q4(already) });
    out.findings.push(finding('NOT-CREDITED', 'finding_already_credited', already, creditedOnPayment));
  }
  if (missing.greaterThan(0)) {
    out.notCredited.push({ period, amount: q4(missing) });
    out.parkedNotRemitted = bills.reduce((s, b) => s.plus(b.parkedVat), new Decimal(0)).times(missing).dividedBy(amount).toDecimalPlaces(4);
    out.findings.push(finding('NOT-CREDITED', record ? 'finding_remittance_short' : 'finding_not_credited', missing));
  }
  return out;
}

type WithheldFindingKey =
  | 'finding_credited' | 'finding_credited_recorded' | 'finding_not_credited' | 'finding_remittance_short'
  | 'finding_nothing_withheld' | 'finding_recorded_nothing_withheld' | 'finding_already_credited' | 'finding_early_released';

/** One reason the creditable IVA and the account that holds it differ, for the tie-out. */
interface Cause {
  amount: Decimal;
  text: string;
}

/**
 * Where the ledger holds the withheld IVA the paper left out or credited, for
 * the creditable tie-out. A payment the ledger parked is held back on both
 * sides and explains nothing. What the paper credits from the month before is
 * `waiting` in the parked account: it counts as the ledger's until the month's
 * determination or a person's transfer takes it out. What is left are the
 * payments whose IVA went whole to the creditable account (posted before
 * migration 410, or with no account for the role), and the undoes, which leave
 * the paper whole and the creditable account by the part that was there.
 *
 * `settled` is what the paper's creditable figure takes out of the parked account, for the month's determination
 * (MNE-001-915): what it credits from the month before, plus what the month parked and the paper credits at once,
 * less what an undo already took out. Negative when the month only undid. The rest of the figure is in 1130.
 *
 * WHICH ACCOUNT HOLDS IT IS SAID BILL BY BILL (`parkedOfBills`), never by netting two totals (MNE-001-1307): a total of
 * the parked account does not say whether the bills credited are the ones it holds, and beside a bill credited with its
 * payment, or one undone in the month, it emptied 1137 for IVA that was in 1130. The ledger's own total is only the cap.
 */
export async function withheldInLedger(
  client: pg.PoolClient,
  entityId: string,
  range: { from: string; to: string },
  before: { from: string; to: string },
  credit: Pick<WithheldVatCredit, 'key' | 'value' | 'awaitingRemittance' | 'credited'>,
  /** By the bills: of `awaitingRemittance`, and of what `credit` takes from the month before, what their payments parked. */
  parkedOfBills: { awaiting: Decimal; credited: Decimal }
): Promise<{ waiting: Decimal; settled: Decimal; causes: Cause[] }> {
  const zero = new Decimal(0);
  const now = await parkedVatMovement(client, entityId, range.from, range.to);
  const causes: Cause[] = [];
  const waits = Decimal.min(parkedOfBills.awaiting, now.parked);
  const onPayment = waits.minus(credit.awaitingRemittance);
  if (onPayment.abs().greaterThan('0.01')) {
    causes.push({
      amount: onPayment,
      text: `IVA withheld to vendors on this month's payments (${credit.key} = ${credit.value}: the ledger credited it on payment, and the paper credits it after its remittance)`,
    });
  }
  // An application undone in its own month nets to nothing on both sides.
  const extra = now.parked.minus(waits);
  const netted = Decimal.min(extra, now.givenBack.negated());
  const apart = extra.minus(netted);
  if (apart.greaterThan('0.01')) {
    causes.push({
      amount: apart,
      text: `IVA withheld to vendors that this month's payments parked in iva_retenido_por_acreditar and the paper credits in the month (${credit.key} = ${credit.value})`,
    });
  }
  const undone = now.givenBack.plus(netted);
  if (undone.abs().greaterThan('0.01')) {
    causes.push({ amount: undone, text: `IVA withheld to vendors of payments undone in the month: the ledger takes it out of iva_retenido_por_acreditar` });
  }
  const ofMonth = undone.plus(apart);
  if (credit.credited.length === 0) return { waiting: zero, settled: ofMonth, causes };
  const fromParked = Decimal.min(parkedOfBills.credited, (await parkedVatMovement(client, entityId, before.from, before.to)).parked);
  let left = fromParked;
  for (const c of credit.credited) {
    const legacy = Decimal.max(0, new Decimal(c.amount).minus(left));
    left = Decimal.max(0, left.minus(c.amount));
    if (legacy.lessThanOrEqualTo('0.01')) continue;
    causes.push({
      amount: legacy,
      text: `IVA withheld to vendors in ${c.period}, remitted with acuse ${c.acknowledgement} (the ledger credited it on payment, and the paper credits it this month)`,
    });
  }
  const waiting = Decimal.max(0, fromParked.minus(now.transferred));
  return { waiting, settled: waiting.plus(ofMonth), causes };
}
