import Decimal from 'decimal.js';
import type pg from 'pg';
import { ValidationError } from '../../utils/errors.js';
import {
  parkedVatMovement, readWithheldVatCreditMonth, WITHHELD_VAT_CREDIT_MONTH_KEY, type WithheldVatCreditMonthAnswer,
} from '../accounting/withheld-vat-parking.js';
import {
  APPLICATION_CREDIT_DATE, desglosarDocumento, desgloseCero, hechosDelMes, ivaDelDesglose, rangoDelMes, sumarDesgloses, withheldByApplicationMonth,
  type Desglose, type Hallazgo, type HechoPagado, type PoliticaBaseExenta, type VendorUndoIvaMonth,
} from '../sat/diot/index.js';
import { entityScope } from '../../database/scope.js';
import { filedReturnInForce, withholdingsRemittedIn, type WithholdingsRemitted } from './filed-returns.js';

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
// AN ADVANCE WAS WITHHELD BEFORE ITS BILL (MNE-001-1370). Its cash left in month
// M, so M's return remits what was withheld on it (art. 1o.-A), and the bill it
// is applied to comes later, in month A. The return after M's could not credit
// it: art. 5o. fr. II asks for the CFDI and fr. III for the VAT to be paid. So
// the paper of A credits it with the rest of the bill's IVA, when M's recorded
// return covers it (`advancesCredited`), and holds it back and names M
// otherwise. A return that falls short covers first what was applied earlier,
// so no earlier paper moves because an advance was applied after it.
//
// An undo (a negative fact) is never held back: it leaves in its own month
// with the rest of the bill's IVA, so the paper never credits more than the ledger.
//
// `payment_month`, WHICH CREDITED IT WITH THE PAYMENT, IS RETIRED (MNE-001-1307,
// #1534): no text of the law allows it. An entity whose row still says it is
// read as every other, and `creditedEarly` names the months it credited too
// soon. What was posted and filed then is not touched, so what a month's filed
// return may have carried is not credited in the next one: it waits until a
// person records that month's amended return (CFF art. 32), or answers the key
// again, which says that no return carried it or that the months are settled.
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

/** CFF art. 20: 1 to 50 cents go down, 51 to 99 up. */
const wholeUnits = (amount: Decimal): Decimal => amount.toDecimalPlaces(2).toDecimalPlaces(0, Decimal.ROUND_HALF_DOWN);

/** MNE-001-1370 · Of a fact's withheld IVA, and of the part the ledger parked, what was withheld on advances, credited or not. */
export function withheldOnAdvancesOf(h: Pick<HechoPagado, 'withheldOnAdvances'>): { amount: Decimal; parked: Decimal } {
  const zero = new Decimal(0);
  return h.withheldOnAdvances.reduce(
    (s, a) => ({ amount: s.amount.plus(a.amount), parked: s.parked.plus(a.parked) }), { amount: zero, parked: zero }
  );
}

/** What an advance of each earlier month withheld on the bills this paper counts, and how much of it the paper credits. */
export interface AdvancesCredited {
  /** The part of a fact's withheld IVA this paper credits, and of its parked IVA. */
  creditedOf: (h: Pick<HechoPagado, 'withheldOnAdvances'>) => { amount: Decimal; parked: Decimal };
  /** By month the cash left, what no recorded return covers: the bills, the amount and the part the ledger parked. */
  waiting: Array<{ period: string; amount: Decimal; parked: Decimal; bills: string[] }>;
  findings: Hallazgo[];
}

/**
 * MNE-001-1370 · What this paper credits of the IVA withheld on advances
 * applied in its month: month by month of the cash, up to what the withholdings
 * return recorded for it covers after what was applied before (LIVA art. 5o.
 * fr. II to IV), or whole when a person states the remittance of the month
 * before. One reading for the months, and one of the record for each.
 */
export async function advancesCredited(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  paper: { year: number; month: number },
  facts: readonly HechoPagado[],
  stated: WithheldVatRemittance | null,
  undoMonth: VendorUndoIvaMonth
): Promise<AdvancesCredited> {
  const zero = new Decimal(0);
  const own = month(paper.year, paper.month);
  const withAdvances = facts.filter((h) => h.withheldOnAdvances.length > 0);
  const periods = [...new Set(withAdvances.flatMap((h) => h.withheldOnAdvances.map((a) => a.period)))].sort();
  const applied = await withheldByApplicationMonth(client, scope.entityId, periods, rangoDelMes(paper.year, paper.month).hasta, undoMonth);
  const share = new Map<string, Decimal>();
  const out: AdvancesCredited = {
    creditedOf: (h) => h.withheldOnAdvances.reduce((s, a) => {
      const part = share.get(a.period) ?? zero;
      return { amount: s.amount.plus(part.times(a.amount).toDecimalPlaces(4)), parked: s.parked.plus(part.times(a.parked).toDecimalPlaces(4)) };
    }, { amount: zero, parked: zero }),
    waiting: [], findings: [],
  };
  for (const period of periods) {
    const rows = withAdvances.flatMap((h) => h.withheldOnAdvances.filter((a) => a.period === period).map((a) => ({ ...a, bill: h.billNumber })));
    const amount = rows.reduce((s, a) => s.plus(a.amount), zero);
    const record = await withholdingsRemittedIn(entityScope(scope.tenantId, scope.entityId), period, client);
    const before = applied.filter((a) => a.period === period && a.appliedIn < own).reduce((s, a) => s.plus(a.amount), zero);
    const remitted = record ? vatRemitted(record) : zero;
    const whole = record ? remitted.greaterThanOrEqualTo(wholeUnits(before.plus(amount))) : stated?.period === period;
    const credit = whole ? amount : Decimal.max(0, Decimal.min(amount, remitted.minus(wholeUnits(before))));
    const part = credit.dividedBy(amount);
    share.set(period, part);
    const bills = [...new Set(rows.map((r) => r.bill))];
    const finding = (suffix: string, key: 'finding_advance_credited' | 'finding_advance_waits', figure: Decimal): void => {
      out.findings.push({
        codigo: `IVA-WP-WITHHELD-VAT-ADVANCE-${suffix}`, severidad: 'aviso', politica: WITHHELD_VAT_CREDIT_MONTH_KEY,
        mensaje: {
          key: `filing.workpaper.withheld_vat.${key}`,
          params: {
            amount: q4(figure), period, month: own, bills: bills.join(', '), recorded: record ? 'yes' : 'no',
            acknowledgement: record?.acknowledgementNumber ?? stated?.acknowledgement ?? '', remitted: q4(remitted),
          },
        },
      });
    };
    if (credit.greaterThan(0)) finding('CREDITED', 'finding_advance_credited', credit);
    const missing = amount.minus(credit);
    if (missing.greaterThan(0)) {
      out.waiting.push({
        period, amount: missing, bills,
        parked: rows.reduce((s, a) => s.plus(a.parked), zero).times(new Decimal(1).minus(part)).toDecimalPlaces(4),
      });
      finding('WAITS', 'finding_advance_waits', missing);
    }
  }
  return out;
}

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
 * MNE-001-1307 · The months in which the ledger credited the IVA withheld to
 * vendors with its payment, in order: of what each month withheld, what no
 * entry parked. By the facts of the papers, month by month, so a month here
 * is the month a paper counted it in. Asked only for an entity whose row still
 * says `payment_month`: one statement for the months and one reading for each.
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
    const early = facts.reduce(
      (sum, h) => sum.plus(Decimal.max(0, Decimal.min(h.ivaRetenido, h.ivaPagado).minus(h.withheldParked))), new Decimal(0)
    );
    if (early.greaterThan('0.01')) out.push({ period, amount: early.toFixed(2) });
  }
  return out;
}

/** `2026-06 (1066.67), 2026-07 (1066.67)`. */
export const monthsText = (months: readonly CreditedEarly[]): string => months.map((m) => `${m.period} (${m.amount})`).join(', ');

/** The one notice of a paper about the retired answer, with every month it credited early. Each paper gives it its own code. */
export function creditedEarlyNotice(months: readonly CreditedEarly[]): Omit<Hallazgo, 'codigo'> {
  return {
    severidad: 'aviso',
    politica: WITHHELD_VAT_CREDIT_MONTH_KEY,
    mensaje: { key: 'filing.workpaper.withheld_vat.finding_credited_early', params: { count: months.length, months: monthsText(months) } },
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
  /** Of `contributions`, what the ledger parked on payment: the DIOT declared the rest whole in its month. */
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
 * `retiredAnswer`: the row still says `payment_month` (MNE-001-1307). What the
 * ledger credited with the payment is then left out while the return filed for
 * that month is its original one, which may have carried it: one reading more.
 */
export async function withheldOfMonthBefore(
  client: pg.PoolClient,
  scope: { tenantId: string; entityId: string },
  paper: { year: number; month: number },
  stated: WithheldVatRemittance | null,
  undoMonth: VendorUndoIvaMonth,
  exemptBase: PoliticaBaseExenta,
  retiredAnswer = false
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
    parked: [], parkedNotRemitted: new Decimal(0), findings: [],
  };
  const { hechos: facts, withheldByMoney } = await hechosDelMes(
    client, scope.entityId, Number(period.slice(0, 4)), Number(period.slice(5)), undoMonth, 'withheld'
  );
  const bills: Array<WithheldOfSupplier & { parkedVat: Decimal }> = [];
  const splitFindings: Hallazgo[] = [];
  for (const h of facts) {
    const r = desglosarDocumento({
      documentId: h.billId, documentNumber: h.billNumber, renglones: h.renglones, ivaCabecera: h.ivaCabecera,
      ivaPagado: h.ivaPagado, porcion: h.porcion, politicaBaseExenta: exemptBase,
    });
    // MNE-001-1370: what an advance had withheld is of the paper of its bill, which was that month's own.
    const earlier = withheldOnAdvancesOf(h);
    const ofMonth = new Decimal(h.ivaRetenido).minus(earlier.amount).toFixed(4);
    const { withheld } = splitWithheld({ ivaPagado: h.ivaPagado, ivaRetenido: ofMonth }, r.desglose);
    const vat = new Decimal(ivaDelDesglose(withheld));
    if (vat.isZero()) continue;
    bills.push({
      documentId: h.billId, documentNumber: h.billNumber, breakdown: withheld, vendorId: h.vendorId, method: h.metodo,
      parkedVat: Decimal.min(vat, Decimal.max(0, new Decimal(h.withheldParked).minus(earlier.parked))),
    });
    splitFindings.push(...r.hallazgos);
  }
  const amount = bills.reduce((s, b) => s.plus(ivaDelDesglose(b.breakdown)), new Decimal(0));
  const remitted = record ? vatRemitted(record) : null;
  const covered = remitted ? remitted.greaterThanOrEqualTo(wholeUnits(amount)) : stated !== null;
  const credit = covered ? amount : Decimal.min(amount, remitted ?? 0);
  const missing = amount.minus(credit);
  const filed = retiredAnswer && bills.some((b) => b.parkedVat.lessThan(ivaDelDesglose(b.breakdown)))
    ? await filedReturnInForce(entityScope(scope.tenantId, scope.entityId), 'iva_monthly', period, client)
    : null;
  const carried = filed?.returnType === 'original' ? filed.acknowledgementNumber : null;
  const finding = (suffix: string, key: WithheldFindingKey, figure: Decimal): Hallazgo => ({
    codigo: `IVA-WP-WITHHELD-VAT-${suffix}`,
    severidad: 'aviso',
    politica: WITHHELD_VAT_CREDIT_MONTH_KEY,
    mensaje: {
      key: `filing.workpaper.withheld_vat.${key}`,
      params: {
        amount: q4(figure), withheld: q4(amount), bills: bills.map((b) => b.documentNumber).join(', '), period,
        month: month(paper.year, paper.month), acknowledgement: record?.acknowledgementNumber ?? stated?.acknowledgement ?? '',
        carried: carried ?? '', remitted: q4(remitted ?? 0), vat: record?.withheldVatPayable ?? '', payable: record?.amountPayable ?? '', paid: record?.amountPaid ?? '',
      },
    },
  });
  if (bills.length === 0) {
    // MNE-001-1370: remitted on advances whose bill comes later, which its own paper credits.
    if (withheldByMoney.some((w) => new Decimal(w.amount).greaterThan(0))) return out;
    if (record && new Decimal(record.withheldVatPayable).greaterThan(0)) {
      out.findings.push(finding('NOTHING-WITHHELD', 'finding_recorded_nothing_withheld', amount));
    } else if (stated) {
      out.findings.push(finding('NOTHING-WITHHELD', 'finding_nothing_withheld', amount));
    }
    return out;
  }
  let already = new Decimal(0);
  if (credit.greaterThan(0)) {
    for (const b of shareOf(bills, credit, amount)) {
      const whole = new Decimal(ivaDelDesglose(b.breakdown));
      const parkedShare = Decimal.min(b.parkedVat.times(credit).dividedBy(amount).toDecimalPlaces(4), whole);
      const now = carried === null ? whole : parkedShare;
      already = already.plus(whole.minus(now));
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
  if (already.greaterThan(0)) {
    out.notCredited.push({ period, amount: q4(already) });
    out.findings.push(finding('NOT-CREDITED', 'finding_already_credited', already));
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
  | 'finding_nothing_withheld' | 'finding_recorded_nothing_withheld' | 'finding_already_credited';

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
 */
export async function withheldInLedger(
  client: pg.PoolClient,
  entityId: string,
  range: { from: string; to: string },
  before: { from: string; to: string },
  credit: Pick<WithheldVatCredit, 'key' | 'value' | 'awaitingRemittance' | 'credited'>,
  /** MNE-001-1370 · Of what this month's applications parked, what an earlier month remitted on their advances: credited here. */
  advances = new Decimal(0)
): Promise<{ waiting: Decimal; settled: Decimal; causes: Cause[] }> {
  const now = await parkedVatMovement(client, entityId, range.from, range.to);
  const causes: Cause[] = [];
  // An application undone in its own month nets to nothing on both sides.
  const extra = now.parked.minus(credit.awaitingRemittance).minus(advances);
  const netted = Decimal.max(0, Decimal.min(extra, now.givenBack.negated()));
  const apart = extra.minus(netted);
  if (apart.abs().greaterThan('0.01')) {
    causes.push({
      amount: apart,
      text: apart.isNegative()
        ? `IVA withheld to vendors on this month's payments (${credit.key} = ${credit.value}: the ledger credited it on payment, and the paper credits it after its remittance)`
        : `IVA withheld to vendors that this month's payments parked in iva_retenido_por_acreditar and the paper credits in the month (${credit.key} = ${credit.value})`,
    });
  }
  const undone = now.givenBack.plus(netted);
  if (undone.abs().greaterThan('0.01')) {
    causes.push({ amount: undone, text: `IVA withheld to vendors of payments undone in the month: the ledger takes it out of iva_retenido_por_acreditar` });
  }
  const ofMonth = undone.plus(Decimal.max(0, apart));
  if (credit.credited.length === 0) {
    const parked = Decimal.max(0, advances.minus(now.transferred));
    return { waiting: parked, settled: parked.plus(ofMonth), causes };
  }
  const earlier = (await parkedVatMovement(client, entityId, before.from, before.to)).parked;
  let left = earlier;
  for (const c of credit.credited) {
    const legacy = Decimal.max(0, new Decimal(c.amount).minus(left));
    left = Decimal.max(0, left.minus(c.amount));
    if (legacy.lessThanOrEqualTo('0.01')) continue;
    causes.push({
      amount: legacy,
      text: `IVA withheld to vendors in ${c.period}, remitted with acuse ${c.acknowledgement} (the ledger credited it on payment, and the paper credits it this month)`,
    });
  }
  const waiting = Decimal.max(0, earlier.minus(left).plus(advances).minus(now.transferred));
  return { waiting, settled: waiting.plus(ofMonth), causes };
}
