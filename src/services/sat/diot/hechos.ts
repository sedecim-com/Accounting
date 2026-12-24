import Decimal from 'decimal.js';
import type pg from 'pg';
import {
  ivaStillParked,
  ivaToReclassify,
  RELEASE_DECIMALS,
  reclassRoles,
  resolveBillMetodoPago,
  vatNotCredited,
  vatKeptCreditableByReclass,
  type MetodoPagoDecision,
} from '../../accounting/iva-cash-basis.js';
import {
  acumuladoDelDocumento,
  porcionDelDocumento,
  DECIMALES_DIOT,
  type PorcionPagada,
  type RenglonDeGasto,
  type TipoFactor,
} from './desglose.js';
import { linesToSplit, type CfdiTaxSummary } from './cfdi-split.js';
import type { Hallazgo } from './hallazgos.js';
import { getPolicy, type PolicyContext } from '../../policy/policy-service.js';
import { LATE_INVOICE_VAT_KEY, VAT_DOCUMENT_DATE } from '../../accounting/vat-support.js';

// ============================================================
// F07c · EL HECHO QUE LA DIOT DECLARA: EL IVA EFECTIVAMENTE PAGADO
//
// La DIOT informa de operaciones PAGADAS, no devengadas. El generador que
// este repositorio tuvo y borró fallaba justo ahí —agregaba sobre `bills` por
// `bill_date`— y la nota de deuda lo dejó escrito para que no se repitiera.
//
// LOS DOS SUCESOS SON LOS DEL MAYOR, Y ESO ES LA TESIS DEL MÓDULO. La
// maquinaria de flujo (iva-cash-basis) ya decide cuándo el IVA de una compra
// es acreditable, y sólo hay dos momentos. Cuál le toca a un gasto lo decide
// DÓNDE ESTÁ SU IVA, no su método (MNE-001-491):
//
//   · el gasto  → un PUE cuyo IVA fue directo a 1130 al contabilizarlo.
//   · el pago   → todo lo demás: el IVA aparcado sale de 1135 y entra a 1130,
//                 en proporción a lo pagado, sea el gasto PPD o PUE.
//
// Construir la DIOT a partir de EXACTAMENTE esos dos sucesos hace que el
// amarre contra el movimiento de 1130 del mes —el paso 6 de la lista de
// comprobación, el que dice «nunca "casi cuadra"»— sea verdadero por
// construcción y no por coincidencia. Cualquier otra definición del hecho
// obliga a explicar la diferencia todos los meses.
//
// POR QUÉ NO SE LLAMA A `ivaReclassificationsFor` PAGO POR PAGO
//
// Era lo natural: recorrer los pagos del mes y sumar lo que cada uno libera.
// La primera versión de este comentario decía que eso inflaba la cifra,
// porque aquella función calcula el previo como «todo lo aplicado al
// documento MENOS lo de este pago» (iva-cash-basis:634) —correcto al
// CONTABILIZAR el pago, cuando los posteriores aún no existen, y sospechoso
// al preguntar en retrospectiva—. SE MIDIÓ CONTRA POSTGRES Y NO INFLA: el
// repartidor es lineal, así que Σᵢ [objetivo(A) − objetivo(A − pᵢ)] se
// telescopa solo y da objetivo(A) exacto. Dos parcialidades de 580 sobre un
// gasto de 1 160 dan 160 por las dos rutas y por el mayor.
//
// Las razones por las que aun así no se usa son otras tres, y ésas sí se
// sostienen:
//
//   1. DEJA FUERA LO QUE NO TIENE IVA. Descarta todo documento cuya
//      liberación sea cero (iva-cash-basis:644), así que un gasto EXENTO o
//      todo al 0 % pagado en el mes no aparecería nunca — y la DIOT declara
//      el VALOR DE LOS ACTOS, no sólo el impuesto. Sería un agujero
//      silencioso justo en el renglón que la migración 063 vino a rescatar.
//   2. LA PREGUNTA ES OTRA. La suya es «qué libera ESTE pago»; la de la DIOT
//      es «cuánto se liberó DURANTE el mes». Cuando coinciden es por la
//      linealidad, no por diseño, y apoyarse en eso es apoyarse en algo que
//      nadie prometió mantener.
//   3. UNA CONSULTA POR PAGO, y cada una vuelve a resolver el método y a leer
//      el mayor para el tope.
//
// Así que lo que se reusa es la pieza que sí responde a la segunda pregunta:
// el repartidor por diferencia de acumulados (`ivaToReclassify`, vía
// `acumuladoDelDocumento`) y el tope real contra lo aparcado
// (`ivaStillParked`). El mes se calcula como acumulado al cierre menos
// acumulado al cierre del mes anterior — que telescopa, y por tanto la suma
// de los doce meses reproduce exactamente el IVA del documento.
//
// THE SPLIT BY RATE OF A BILL BORN FROM A CFDI (MNE-001-563)
//
// The lines of a fact are the bill's own, with one exception. A bill approved
// from an AI draft under `lineas_factura_desde = poliza` holds the debits of
// the entry: no VAT on them, and no rate when the CFDI mixes regimes. Such
// lines cannot say the split, so the fact carries the lines of its CFDI's
// summary instead (`linesToSplit`, cfdi-split.ts). The CFDI is found by
// provenance, `pre_registrations.bill_id`, never by UUID: a bill captured by
// hand has no pre-registration and is always read from its own lines. The
// event, the share and the VAT paid of the fact do not change, and nothing is
// written: the DIOT and the VAT workpaper read the same fact.
//
// THE DAY OF A VENDOR CHEQUE (MNE-001-559, #700)
//
// A payment counts on its own date, except a cheque: its price is paid the day
// the bank cashes it (the rule of #700), and since MNE-001-508 the ledger
// credits its IVA on that day. The facts follow the ledger, so the tie-out
// against 1130 still holds: a cheque whose own entries credited the IVA before
// the cashing (every cheque recorded before MNE-001-508, and a foreign-currency
// one still) keeps its payment date, and any other cheque counts on
// `check_cleared_date`. With no cashing that date is NULL and the share enters
// no month.
//
// THE DAY OF AN APPLICATION (MNE-001-679, #787)
//
// Creditable VAT is credited in the month it is effectively paid (LIVA art.
// 5o. fr. III), and cash on account pays a bill the day it is applied to it,
// when the vendor's claim is extinguished (art. 1o.-B, first paragraph); the
// DIOT reports that month (art. 32 fr. VIII). `payment apply --date` stores
// that day (`applied_on`, migration 344) and dates its entry by it
// (MNE-001-678), so each application counts on its own day
// (`APPLICATION_CREDIT_DATE`): the later of the day it was applied and its
// payment's day above. A transfer of March applied in May counts in May, where
// the ledger debited the creditable account; cash applied before its cashing
// still waits for the bank. A row with no stored day, written before the day
// was kept, reads its payment's date as it always did, so no month already
// shown moves. The two notices about checks read the same days (MNE-001-747,
// `checksToFlag`): one that still waits for its cashing is named from the month
// it was applied in, and one credited before its cashing in the month the facts
// count that application in.
//
// THE DAY OF AN UNDO (MNE-001-682, #855)
//
// `payment unapply` re-parks the IVA its application credited and `payment
// reverse` mirrors every entry of the payment, both dated on the day of the
// undo, which the row stores (`UNDONE_ON`). The facts follow the ledger: an
// application counts from its day until the day it was undone, so the month
// it counted in keeps what it declared, whenever it is built, and the month of
// the undo takes it out: a bill's month is what stood applied at its end less
// what stood at its start, and it can be negative. An undo dated in the
// application's own month nets with it there. The credit is a right that
// needs the tax paid on a bill (LIVA art. 5o. fr. III), so it is given up when
// the books say the bill is owed again and its cash is back on account, which
// credits nothing until it is applied; a receipt, whose IVA is a debt once the
// money is in, keeps it caused. The month of the undo says so
// (`DIOT-PAYMENT-UNDONE`), because an application that should never have
// existed may call for an amended return of the month it counted in instead
// (CFF art. 32).
//
// That is the default of the panel key `vendor_undo_iva_month` (MNE-001-754,
// ADR-0006): `undo_month`. Under `payment_month` the firm amends instead: an
// application undone at any time counts in no month, so the month it counted
// in no longer counts it and the month of the undo takes nothing out. The
// ledger is the same under both, so the papers part from it in those two
// months, and say why (`apartFromLedger`).
//
//
// THE IVA THE LEDGER DID NOT CREDIT (MNE-001-906, #1075)
//
// The IVA of an expense that is not deductible is not creditable (LIVA art.
// 5o. fr. I). A bill posted that way debits its IVA to the non-deductible
// expense with the expense itself and nothing to 1135 or 1130. The mark is
// read where it cannot be reworded, in the lines of the bill's own entry by
// the role of their accounts (`vatNotCredited`, one statement a month), never
// in a description. Such a bill is declared by its payments, whatever its
// method, since the DIOT reports what was paid; the month credits nothing for
// it, as the ledger did, and the fact carries the share of its header IVA the
// month paid as `nonCreditableVat`. `DIOT-IVA-NOT-CREDITABLE` names it, and the
// file declares it in its §3.4 box (MNE-001-918, sat-batch.ts).
//
// MNE-001-1189 · A bill the AP door reclassified as non-deductible (cash above
// the LISR art. 27 fr. III limit, its draft approved and standing) is read the
// same way from the month its reclassification is dated in: its own entry
// parked the IVA in 1135, but the reclassification took it out of 1135 or 1130
// where it sat, so its payments credit nothing (`vatNotCredited`).
//
// MNE-001-1003 · A CFDI billed on behalf of a third party and answered as that
// third party's debt debits the whole CFDI to the third-party receivable role: it is read as a
// non-deductible expense is, and listed apart (`thirdPartyBills`). The IVA paper
// keeps it; whether the DIOT declares it is the firm's answer to
// diot_third_party_vat (diot-service.ts).
//
// MNE-001-908 · A restaurant meal split by LISR art. 28 fr. XX debits both the
// non-deductible expense and 1135: only the deductible share of its IVA was
// parked. Its payments credit what the ledger releases, and the rest of the
// month's share of its header IVA is named the same way, as `nonCreditableVat`,
// instead of as a cap nobody explains. MNE-001-1031: what they release is each
// payment's pro rata of that share, not the header's capped by it, so a half
// paid credits half of it (LIVA art. 5o. fr. I and III; art. 17).
//
// MNE-001-1325 · A BILL WITH NO DOCUMENT. LIVA art. 5o. fr. II credits VAT only
// with a CFDI, a customs document or a foreign receipt (RMF 2026 rule
// 2.7.1.14; vat-support.ts). The payment of a bill that has none of them
// left its VAT in 1135 and stored how much on the application
// (`vat_unsupported_amount`), so the month credits that much less, the file
// declares it in its §3.4 box, and `DIOT-VAT-WITHOUT-DOCUMENT` names the bill.
// When `bill support add` gives it its document, the application no longer holds
// it and the month of the payment credits it.
//
// MNE-001-1370 · THE WITHHOLDING FOLLOWS THE MONEY, THE ACTS FOLLOW THE
// APPLICATION. LIVA art. 1o.-A withholds "en el momento en el que pague el
// precio o la contraprestación y sobre el monto de lo efectivamente pagado",
// and art. 1o.-B counts an advance as consideration collected. So cash on account
// applied to a bill in a later month withheld on the day it left
// (`withheldLateral`), while the acts and their creditable IVA stay in the
// month of the application, which has the CFDI (art. 5o. fr. II; MNE-001-679).
// The facts keep the acts, with `ivaRetenido` as the part of them that was
// withheld; `withheldByMoney` is what each month withheld, bill by bill, and
// what the DIOT and the remittance read.
//
// ============================================================

/** MNE-001-1370 · Of a fact, what was withheld on cash that left in a month before the application's. */
export interface WithheldOnAdvance {
  /** YYYY-MM of the day the cash left. */
  period: string;
  /** In the functional currency, four decimals. */
  amount: string;
  /** Of it, what the application took to the parked role's account. */
  parked: string;
  /** The first day the cash left and the first it was applied, 'AAAA-MM-DD'. */
  paidOn: string;
  appliedOn: string;
  /** The cash had been applied before and undone: its month already withheld on it. */
  reused: boolean;
}

/** MNE-001-1370 · What a month withheld on one bill, by the day its money left. */
export interface WithheldByMoney {
  billId: string;
  billNumber: string;
  vendorId: string;
  method: MetodoPagoDecision;
  /** Net of what the month undid, in the functional currency, four decimals. */
  amount: string;
  /** Of it, what falls on cash freed by an undo, which was withheld on before. */
  reused: string;
}

/** Un documento y el tramo suyo que este mes declaró como pagado. */
export interface HechoPagado {
  billId: string;
  billNumber: string;
  vendorId: string;
  metodo: MetodoPagoDecision;
  /**
   * Which event declares the bill: its own entry (`bill`, declared whole in
   * its month) or its payments (`payment`, the month's increment).
   */
  event: 'bill' | 'payment';
  /** `bills.tax_amount` en moneda del documento: la cabecera. */
  ivaCabecera: string;
  /** El IVA acreditable que el mes reconoció, en moneda funcional. */
  ivaPagado: string;
  /**
   * El IVA retenido a este tercero en el tramo, en moneda funcional: of the acts, whenever their money left. What the
   * month itself withheld is `withheldByMoney` (MNE-001-1370).
   */
  ivaRetenido: string;
  /** MNE-001-1370 · Of `ivaRetenido`, what earlier months withheld, one row a month. Empty for a bill with no advance. */
  withheldOnAdvances: WithheldOnAdvance[];
  /**
   * MNE-001-909 · Of `ivaRetenido`, what the month's payments took to the parked role's account (migration
   * 408): the DIOT credits it after its remittance. '0.0000' for a payment the ledger credited whole.
   */
  withheldParked: string;
  /**
   * MNE-001-906 · The IVA of the month's share that is not creditable, in the
   * functional currency: the bill's entry took it to the non-deductible expense,
   * whole or, for a split meal (MNE-001-908), but for the share it parked.
   * '0.0000' for every other bill. Never part of `ivaPagado`.
   */
  nonCreditableVat: string;
  /**
   * What the month undid of the payments applied to the bill, in its currency
   * ('0.0000' when nothing): `ivaPagado`, `ivaRetenido` and `porcion` are
   * already net of it, and negative when it outweighs what the month applied.
   */
  undoneInMonth: string;
  porcion: PorcionPagada;
  renglones: RenglonDeGasto[];
}

export interface RangoDelMes {
  /** 'AAAA-MM-01'. */
  desde: string;
  /** Último día del mes, 'AAAA-MM-DD'. */
  hasta: string;
}

interface FilaGasto {
  id: string;
  bill_number: string;
  vendor_id: string;
  tax_amount: string;
  total_amount: string;
  exchange_rate: string;
  amount_paid: string;
  terms: string | null;
  memo: string | null;
  cfdi_uuid: string | null;
  aplicado_hasta_fin?: string;
  aplicado_hasta_inicio?: string;
  undone_in_month?: string;
  undone_from_before?: string;
  counted_since?: string | null;
  /** MNE-001-754 · Under payment_month: the two cumulatives as the ledger moved them (`stoodOn`). */
  ledger_hasta_fin?: string;
  ledger_hasta_inicio?: string;
  /** MNE-001-909 · What the applications of the month that count at its end took to the parked role's account. */
  withheld_parked?: string;
  /** MNE-001-1325 · The VAT held for lack of a document, at the same four cut-offs as the applied amounts, and that document's day when it is later. */
  held_hasta_fin?: string;
  held_hasta_inicio?: string;
  ledger_held_fin?: string;
  ledger_held_inicio?: string;
  vat_document_on?: string | null;
  /** MNE-001-754 · Applied in the month and undone after it, and the first day of that undo. */
  undone_later?: string;
  first_undone_on?: string | null;
}

/** MNE-001-754 · The answers of `vendor_undo_iva_month`. */
export type VendorUndoIvaMonth = 'undo_month' | 'payment_month';

/**
 * MNE-001-754 · The panel key that decides in which month the DIOT and the IVA
 * workpaper take out an undone vendor application (pending-catalog.ts).
 */
export const VENDOR_UNDO_IVA_MONTH_KEY = 'vendor_undo_iva_month';

/**
 * MNE-001-754 · The reader of `vendor_undo_iva_month`. The two callers of
 * `hechosDelMes` (the DIOT and the IVA workpaper) call it once per month and
 * hand the answer over; nothing reads it per application. Any value but
 * `payment_month` reads as the default, `undo_month`.
 */
export async function readVendorUndoIvaMonth(
  ctx: PolicyContext,
  client: pg.PoolClient
): Promise<{ key: string; value: VendorUndoIvaMonth; defined: boolean }> {
  const p = await getPolicy(ctx, VENDOR_UNDO_IVA_MONTH_KEY, client);
  return { key: p.key, value: p.value === 'payment_month' ? 'payment_month' : 'undo_month', defined: p.defined };
}

/** What the papers part from the ledger in a month, under `payment_month`: the bill and why. */
export interface ApartFromLedger {
  billId: string;
  billNumber: string;
  /** The papers' IVA less what the ledger moved for the bill that month. */
  iva: string;
  text: string;
}

const q = (d: Decimal): string => {
  const rounded = d.toDecimalPlaces(DECIMALES_DIOT);
  return (rounded.isZero() ? new Decimal(0) : rounded).toFixed(DECIMALES_DIOT);
};

/**
 * MNE-001-909 · Narrows a reading to the bills whose CFDI withheld IVA: the IVA
 * workpaper's look at an earlier month, for what that month withheld (LIVA art.
 * 5o. fr. IV). The DIOT asks for it through that same look.
 */
const WITHHELD_ONLY = `AND EXISTS (SELECT 1 FROM xml_documents x
                     WHERE lower(x.cfdi_uuid) = lower(b.cfdi_uuid) AND x.entity_id = b.entity_id AND x.total_iva_retenido > 0)`;

/** Primer y último día del mes, como los espera Postgres. */
export function rangoDelMes(anio: number, mes: number): RangoDelMes {
  const dosDigitos = String(mes).padStart(2, '0');
  const ultimo = new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
  return { desde: `${anio}-${dosDigitos}-01`, hasta: ultimo };
}

/**
 * Los gastos contabilizados en el mes: los candidatos al suceso «gasto».
 *
 * `journal_entry_id IS NOT NULL` y no `status`: es la marca que
 * `postBillEntry` escribe y la llave de su idempotencia, así que es la única
 * que responde a la pregunta que importa —si este gasto movió el mayor— sin
 * depender de que alguien mantenga el `status` al día.
 */
async function gastosDelMes(
  client: pg.PoolClient,
  entityId: string,
  rango: RangoDelMes,
  withheldOnly: boolean
): Promise<FilaGasto[]> {
  const { rows } = await client.query<FilaGasto>(
    `SELECT b.id, b.bill_number, b.vendor_id,
            b.tax_amount::text, b.total_amount::text, b.exchange_rate::text,
            b.amount_paid::text, b.terms, b.memo, b.cfdi_uuid
       FROM bills b
      WHERE b.entity_id = $1
        AND b.bill_date >= $2::date AND b.bill_date <= $3::date
        AND b.journal_entry_id IS NOT NULL
        AND b.status NOT IN ('void', 'cancelled')
        ${withheldOnly ? WITHHELD_ONLY : ''}
      ORDER BY b.bill_number`,
    [entityId, rango.desde, rango.hasta]
  );
  return rows;
}

/**
 * True for a payment `vp` whose own entries debited the creditable-IVA account
 * before its cashing, or with no cashing recorded: the ledger credited that
 * cheque on its payment day.
 */
const CREDITED_BEFORE_CASHING = `EXISTS (
            SELECT 1
              FROM journal_entries je
              JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
              JOIN account_roles ar ON ar.account_id = jel.account_id AND ar.entity_id = je.entity_id
                                   AND ar.qualifier IS NULL AND ar.role = '${reclassRoles('received').to}'
             WHERE je.entity_id = vp.entity_id AND je.source_id = vp.id AND je.status = 'posted'
               AND je.source_type IN ('vendor_payment', 'vendor_application')
               AND jel.debit_amount > 0
               AND (vp.check_cleared_date IS NULL OR je.entry_date < vp.check_cleared_date))`;

// CONTRACT: the day a vendor payment's cash counts as paid for the DIOT and
// the IVA workpaper (SAT deliverables): its date, or the cashing day of a
// cheque that waited for it, and NULL while it has no cashing: it enters no
// month. Read over a `vendor_payments vp` row. Since MNE-001-679 it is no
// longer the day every application of the payment counts on: that is
// `APPLICATION_CREDIT_DATE`, which is never earlier. The DIOT changes
// compatibly: only an application with a stored day later than this one moves,
// to the month of that day.
export const CREDIT_DATE = `CASE WHEN vp.payment_method <> 'check' OR ${CREDITED_BEFORE_CASHING}
                 THEN vp.payment_date ELSE vp.check_cleared_date END`;

/**
 * The day a vendor application was applied to its bill: the one its row stores
 * (`applied_on`, migration 344), or its payment's date for a row written before
 * a writer stored it. Read over `payment_applications pa` and its
 * `vendor_payments vp`.
 */
export const APPLIED_ON = `COALESCE(pa.applied_on, vp.payment_date)`;

/**
 * CONTRACT: the day on which the DIOT and the IVA workpaper (SAT deliverables)
 * count one vendor application, and the VAT over-credit census names its month
 * (MNE-001-562): the later of `APPLIED_ON` and its payment's `CREDIT_DATE`
 * (LIVA art. 5o. fr. III and 1o.-B). NULL while `CREDIT_DATE` is NULL.
 * NOTE: `date_larger`, the function behind `max(date)`, and not GREATEST:
 * GREATEST skips a NULL and would return the application's own day for a
 * payment that still waits for its cashing.
 */
export const APPLICATION_CREDIT_DATE = `date_larger(${APPLIED_ON}, ${CREDIT_DATE})`;

/**
 * CONTRACT: the day a vendor application was undone, by `payment unapply` or
 * by its payment's `payment reverse`: both close the row with the day of the
 * event (`unapplied_at`, migrations 105 and 118), the day of the entry that
 * took its IVA out of the creditable account. NULL while the row is live. The
 * DIOT and the IVA workpaper (SAT deliverables) take the application out in
 * the month of this day (MNE-001-682): they change compatibly, only in a month
 * in which an application was undone, by what the ledger took out of it.
 * NOTE: a timestamp written from a date and read back as one on the same pool,
 * as migration 105 prescribes for a reader "as of" a day.
 */
export const UNDONE_ON = `pa.unapplied_at::date`;

/** The two days of an application, for `stoodOn`: `cd.credited_on` and `cd.undone_on`. */
const EVENT_DAYS = `CROSS JOIN LATERAL (SELECT ${APPLICATION_CREDIT_DATE} AS credited_on, ${UNDONE_ON} AS undone_on) cd`;

/**
 * True when the application stood on `day`: counted by then and not undone by
 * then. One undone before its credit day (a cheque unapplied before the bank
 * cashed it) never stands, as the ledger never credited it.
 */
const stoodOn = (day: string): string =>
  `(cd.credited_on <= ${day} AND (cd.undone_on IS NULL OR cd.undone_on > ${day}))`;

/**
 * MNE-001-754 · True when the application counts on `day` for the papers:
 * `stoodOn` under `undo_month`; under `payment_month` (the boolean parameter
 * `amend`) only while it is live, so an undone one counts on no day.
 */
const countsOn = (day: string, amend: string): string =>
  `(cd.credited_on <= ${day} AND (cd.undone_on IS NULL OR (NOT ${amend} AND cd.undone_on > ${day})))`;

/**
 * MNE-001-1370 · The days of an application's withholding, as `w`: when its
 * cash left (`CREDIT_DATE`; a cheque, when the bank cashed it) and the day the
 * month withholds on it, `withheld_on`. They are one but for two cases:
 *
 *   · a vendor credit moves no cash: it settles the bill, which counts as paid
 *     (LIVA art. 1o.-B), on the day it is applied;
 *   · cash freed by an undo and applied again was withheld on already. Under
 *     `undo_month` the month that withheld keeps it and the month of the undo
 *     gives it back, so what is applied again counts from the undo: the two net
 *     to one withholding. `reused` marks it: the payment cannot cover this
 *     application and every one before it. Under `payment_month` an undone
 *     application counts nowhere, and nothing is reused.
 *
 * An application undone in the month it counted in withheld nothing, like its
 * acts: `stood` is false. `amend` is the boolean parameter of the statement.
 */
const withheldLateral = (amend: string): string => `CROSS JOIN LATERAL (
        SELECT ${CREDIT_DATE} AS left_on, ${APPLICATION_CREDIT_DATE} AS credited_on, ${UNDONE_ON} AS undone_on
      ) cd
      CROSS JOIN LATERAL (
        SELECT (NOT ${amend} AND COALESCE(SUM(o.amount_applied), 0) + pa.amount_applied > vp.payment_amount) AS reused,
               MAX(o.unapplied_at::date) FILTER (WHERE o.unapplied_at::date <= ${APPLIED_ON}) AS freed_on
          FROM payment_applications o
         WHERE o.payment_id = pa.payment_id AND (o.created_at, o.id) < (pa.created_at, pa.id)
           AND (o.unapplied_at IS NULL
             OR to_char(o.unapplied_at::date, 'YYYY-MM') > to_char(date_larger(COALESCE(o.applied_on, vp.payment_date), cd.left_on), 'YYYY-MM'))
      ) before
      CROSS JOIN LATERAL (
        SELECT (before.reused AND before.freed_on IS NOT NULL AND vp.payment_method <> 'vendor_credit') AS reused,
               CASE WHEN vp.payment_method = 'vendor_credit' THEN cd.credited_on
                    WHEN before.reused AND before.freed_on IS NOT NULL THEN date_larger(cd.left_on, before.freed_on)
                    ELSE cd.left_on END AS withheld_on,
               (cd.undone_on IS NULL OR to_char(cd.undone_on, 'YYYY-MM') > to_char(cd.credited_on, 'YYYY-MM')) AS stood
      ) w`;

/** MNE-001-1370 · `countsOn`, for the withholding: from the day the money left. */
const withheldBy = (day: string, amend: string): string =>
  `(w.stood AND w.withheld_on <= ${day} AND (cd.undone_on IS NULL OR (NOT ${amend} AND cd.undone_on > ${day})))`;

/** An application the month undid: one that counted before the month, when `before` is set. */
const undoneInMonth = (before = false): string =>
  `(cd.undone_on >= $2::date AND cd.undone_on <= $3::date AND cd.credited_on ${before ? '< $2::date' : '<= cd.undone_on'})`;

/**
 * The bills whose applied amount the month moved, with what stood applied at
 * the month's end and at the end of the month BEFORE. Each application counts
 * from its own day, `APPLICATION_CREDIT_DATE` (MNE-001-679), until the day it
 * was undone, `UNDONE_ON` (MNE-001-682): a month that undid more than it
 * applied comes back with the lower figure at its end.
 *
 * MNE-001-754 · Under `payment_month` (`amend`) an undone application counts
 * on no day (`countsOn`), and the row also carries the ledger's two
 * cumulatives (`stoodOn`) and what the month applied that was undone later:
 * a bill is kept when either pair moved. Same statement, same joins.
 *
 * LA ENTIDAD SE ACOTA DOS VECES A PROPÓSITO. `payment_applications` no tiene
 * `entity_id` —es la tabla puente—, así que la frontera tiene que venir de
 * sus dos extremos. Fijar sólo `bills` dejaría entrar el pago de otra
 * entidad aplicado al mismo gasto, y fijar sólo `vendor_payments` dejaría
 * entrar el gasto ajeno: es la octava aparición de la frontera de entidad en
 * este proyecto y la primera en la que el cruce no filtra datos, los declara.
 */
async function gastosPagadosEnElMes(
  client: pg.PoolClient,
  entityId: string,
  rango: RangoDelMes,
  amend: boolean,
  withheldOnly: boolean
): Promise<FilaGasto[]> {
  const sumWhere = (p: string, column = 'amount_applied'): string => `COALESCE(SUM(pa.${column}) FILTER (WHERE ${p}), 0)`;
  const held = (p: string): string => `${sumWhere(p, 'vat_unsupported_amount')}::text`;
  const atEnd = sumWhere(countsOn('$3::date', '$4::boolean'));
  const atStart = sumWhere(countsOn('($2::date - 1)', '$4::boolean'));
  const ledgerAtEnd = sumWhere(stoodOn('$3::date'));
  const ledgerAtStart = sumWhere(stoodOn('($2::date - 1)'));
  const undoneLater = '(cd.credited_on >= $2::date AND cd.credited_on <= $3::date AND cd.undone_on > $3::date)';
  const { rows } = await client.query<FilaGasto>(
    `SELECT b.id, b.bill_number, b.vendor_id,
            b.tax_amount::text, b.total_amount::text, b.exchange_rate::text,
            b.amount_paid::text, b.terms, b.memo, b.cfdi_uuid,
            ${atEnd}::text AS aplicado_hasta_fin,
            ${atStart}::text AS aplicado_hasta_inicio,
            COALESCE(SUM(pa.amount_applied) FILTER (WHERE ${undoneInMonth()}), 0)::text AS undone_in_month,
            COALESCE(SUM(pa.amount_applied) FILTER (WHERE ${undoneInMonth(true)}), 0)::text AS undone_from_before,
            to_char(MIN(cd.credited_on) FILTER (WHERE ${undoneInMonth(true)}), 'YYYY-MM-DD') AS counted_since,
            ${ledgerAtEnd}::text AS ledger_hasta_fin,
            ${ledgerAtStart}::text AS ledger_hasta_inicio,
            COALESCE(SUM(pa.withheld_vat_parked) FILTER (
              WHERE cd.credited_on >= $2::date AND ${countsOn('$3::date', '$4::boolean')}), 0)::text AS withheld_parked,
            ${held(countsOn('$3::date', '$4::boolean'))} AS held_hasta_fin,
            ${held(countsOn('($2::date - 1)', '$4::boolean'))} AS held_hasta_inicio,
            ${held(stoodOn('$3::date'))} AS ledger_held_fin,
            ${held(stoodOn('($2::date - 1)'))} AS ledger_held_inicio,
            to_char(${VAT_DOCUMENT_DATE}, 'YYYY-MM-DD') AS vat_document_on,
            ${sumWhere(undoneLater)}::text AS undone_later,
            to_char(MIN(cd.undone_on) FILTER (WHERE ${undoneLater}), 'YYYY-MM-DD') AS first_undone_on
       FROM bills b
       JOIN payment_applications pa ON pa.bill_id = b.id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      ${EVENT_DAYS}
      WHERE b.entity_id = $1
        AND vp.entity_id = $1
        AND vp.journal_entry_id IS NOT NULL
        AND vp.status <> 'void'
        AND cd.credited_on <= $3::date
        AND b.status NOT IN ('void', 'cancelled')
        ${withheldOnly ? WITHHELD_ONLY : ''}
      GROUP BY b.id, b.bill_number, b.vendor_id, b.tax_amount, b.total_amount,
               b.exchange_rate, b.amount_paid, b.terms, b.memo, b.cfdi_uuid
     HAVING ${atEnd} <> ${atStart} OR ($4::boolean AND ${ledgerAtEnd} <> ${ledgerAtStart})
      ORDER BY b.bill_number`,
    [entityId, rango.desde, rango.hasta, amend]
  );
  return rows;
}

interface WithheldRow extends FilaGasto {
  withheld_through: string;
  withheld_before: string;
  reused: string;
}

/**
 * MNE-001-1370 · The bills whose CFDI withheld IVA and whose withheld-on cash
 * the month moved, with what stood at its end and at the end of the month
 * before. Scoped at both ends, as `gastosPagadosEnElMes`.
 */
async function withheldInMonth(client: pg.PoolClient, entityId: string, range: RangoDelMes, amend: boolean): Promise<WithheldRow[]> {
  const sum = (p: string): string => `COALESCE(SUM(pa.amount_applied) FILTER (WHERE ${p}), 0)`;
  const atEnd = sum(withheldBy('$3::date', '$4::boolean'));
  const atStart = sum(withheldBy('($2::date - 1)', '$4::boolean'));
  const { rows } = await client.query<WithheldRow>(
    `SELECT b.id, b.bill_number, b.vendor_id, b.tax_amount::text, b.total_amount::text, b.exchange_rate::text,
            b.amount_paid::text, b.terms, b.memo, b.cfdi_uuid,
            ${atEnd}::text AS withheld_through, ${atStart}::text AS withheld_before,
            ${sum(`w.reused AND w.withheld_on >= $2::date AND ${withheldBy('$3::date', '$4::boolean')}`)}::text AS reused
       FROM bills b
       JOIN payment_applications pa ON pa.bill_id = b.id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      ${withheldLateral('$4::boolean')}
      WHERE b.entity_id = $1 AND vp.entity_id = $1
        AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void'
        AND w.withheld_on <= $3::date
        AND b.status NOT IN ('void', 'cancelled')
        ${WITHHELD_ONLY}
      GROUP BY b.id
     HAVING ${atEnd} <> ${atStart}
      ORDER BY b.bill_number`,
    [entityId, range.desde, range.hasta, amend]
  );
  return rows;
}

interface AdvanceRow {
  bill_id: string;
  period: string;
  applied: string;
  parked: string;
  paid_on: string;
  applied_on: string;
  reused: boolean;
}

/** MNE-001-1370 · What the month applied to these bills of cash that had left in an earlier one, by the month it left. */
async function advancesAppliedInMonth(
  client: pg.PoolClient, entityId: string, billIds: readonly string[], range: RangoDelMes, amend: boolean
): Promise<Map<string, AdvanceRow[]>> {
  const byBill = new Map<string, AdvanceRow[]>();
  if (billIds.length === 0) return byBill;
  const { rows } = await client.query<AdvanceRow>(
    `SELECT pa.bill_id, to_char(cd.left_on, 'YYYY-MM') AS period, SUM(pa.amount_applied)::text AS applied,
            COALESCE(SUM(pa.withheld_vat_parked), 0)::text AS parked, to_char(MIN(cd.left_on), 'YYYY-MM-DD') AS paid_on,
            to_char(MIN(${APPLIED_ON}), 'YYYY-MM-DD') AS applied_on, w.reused
       FROM payment_applications pa
       JOIN bills b ON b.id = pa.bill_id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      ${withheldLateral('$5::boolean')}
      WHERE b.entity_id = $1 AND vp.entity_id = $1 AND pa.bill_id = ANY($2::uuid[])
        AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void' AND vp.payment_method <> 'vendor_credit'
        AND cd.credited_on >= $3::date AND cd.left_on < $3::date AND ${countsOn('$4::date', '$5::boolean')}
      GROUP BY pa.bill_id, 2, w.reused
      ORDER BY pa.bill_id, 2, w.reused`,
    [entityId, [...billIds], range.desde, range.hasta, amend]
  );
  for (const r of rows) byBill.set(r.bill_id, [...(byBill.get(r.bill_id) ?? []), r]);
  return byBill;
}

/** MNE-001-1370 · What one month's cash withheld on what each month applied of it. */
export interface WithheldApplied {
  /** YYYY-MM the cash left in. */
  period: string;
  /** YYYY-MM it was applied in. */
  appliedIn: string;
  amount: string;
}

/**
 * MNE-001-1370 · Of the cash that left in each of `periods`, what was withheld
 * by the month that applied it, as it stands at the end of `through`: the order
 * in which a recorded remittance of that month is credited.
 */
export async function withheldByApplicationMonth(
  client: pg.PoolClient, entityId: string, periods: readonly string[], through: string, undoMonth: VendorUndoIvaMonth
): Promise<WithheldApplied[]> {
  if (periods.length === 0) return [];
  const { rows } = await client.query<{ bill_id: string; total_amount: string; exchange_rate: string; period: string; applied_in: string; applied: string }>(
    `SELECT b.id AS bill_id, b.total_amount::text, b.exchange_rate::text, to_char(cd.left_on, 'YYYY-MM') AS period,
            to_char(cd.credited_on, 'YYYY-MM') AS applied_in, SUM(pa.amount_applied)::text AS applied
       FROM bills b
       JOIN payment_applications pa ON pa.bill_id = b.id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      ${withheldLateral('$4::boolean')}
      WHERE b.entity_id = $1 AND vp.entity_id = $1
        AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void' AND vp.payment_method <> 'vendor_credit'
        AND to_char(cd.left_on, 'YYYY-MM') = ANY($2::text[]) AND ${countsOn('$3::date', '$4::boolean')}
        AND b.status NOT IN ('void', 'cancelled')
        ${WITHHELD_ONLY}
      GROUP BY b.id, 4, 5
      ORDER BY 4, 5, b.id`,
    [entityId, [...periods], through, undoMonth === 'payment_month']
  );
  const stated = await retencionesDe(client, entityId, [...new Set(rows.map((r) => r.bill_id))]);
  return rows.map((r) => ({
    period: r.period, appliedIn: r.applied_in,
    amount: acumuladoDelDocumento(stated.get(r.bill_id) ?? '0', r.applied, r.total_amount, r.exchange_rate),
  }));
}

interface CheckRow extends FilaGasto {
  label: string;
  signed_on: string;
  /** The days of the applications the row sums, in order (`APPLIED_ON`). */
  applied_on: string;
  cashed_on: string | null;
  applied: string;
}

/**
 * The cheques the month has to speak of, one row per cheque and bill: the one
 * that holds its IVA and has no cashing recorded, and the one credited in this
 * month that the bank cashed in a later one. Live applications of completed
 * payments only, scoped at both ends of the bridge.
 *
 * CONTRACT: MNE-001-747 · each application is read on the day the facts read
 * it, so the notices of the DIOT and of the IVA workpaper (SAT deliverables)
 * speak of the month the facts count, and only of what was applied by then
 * (LIVA art. 1o.-B). One credited before its cashing is named in the month of
 * its `APPLICATION_CREDIT_DATE`. That day is NULL for a check that waits for
 * its cashing, which is named from the month of its `APPLIED_ON`: before it,
 * the check had paid nothing of the bill. The figures declared do not move,
 * and a row with no stored day reads its payment's date, as it always did.
 */
async function checksToFlag(
  client: pg.PoolClient,
  entityId: string,
  range: RangoDelMes
): Promise<CheckRow[]> {
  const { rows } = await client.query<CheckRow>(
    `SELECT b.id, b.bill_number, b.vendor_id,
            b.tax_amount::text, b.total_amount::text, b.exchange_rate::text,
            b.amount_paid::text, b.terms, b.memo, b.cfdi_uuid,
            COALESCE(vp.check_number, vp.payment_number) AS label,
            to_char(vp.payment_date, 'YYYY-MM-DD') AS signed_on,
            to_char(vp.check_cleared_date, 'YYYY-MM-DD') AS cashed_on,
            array_to_string(array_agg(DISTINCT ${APPLIED_ON} ORDER BY ${APPLIED_ON}), ', ') AS applied_on,
            SUM(pa.amount_applied)::text AS applied
       FROM bills b
       JOIN payment_applications pa ON pa.bill_id = b.id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      CROSS JOIN LATERAL (SELECT ${CREDITED_BEFORE_CASHING} AS early) e
      WHERE b.entity_id = $1
        AND vp.entity_id = $1
        AND vp.journal_entry_id IS NOT NULL
        AND vp.status = 'completed'
        AND vp.payment_method = 'check'
        AND pa.unapplied_at IS NULL
        AND b.status NOT IN ('void', 'cancelled')
        AND ((NOT e.early AND vp.check_cleared_date IS NULL AND ${APPLIED_ON} <= $3::date)
          OR (e.early AND vp.check_cleared_date > $3::date
              AND ${APPLICATION_CREDIT_DATE} BETWEEN $2::date AND $3::date))
      GROUP BY b.id, vp.id
      ORDER BY vp.payment_date, vp.payment_number, b.bill_number`,
    [entityId, range.desde, range.hasta]
  );
  return rows;
}

interface FilaRenglon {
  bill_id: string;
  tipo_factor: string;
  tax_rate: string | null;
  valor_actos: string | null;
  line_amount: string;
  tax_amount: string;
}

async function renglonesDe(
  client: pg.PoolClient,
  entityId: string,
  billIds: readonly string[]
): Promise<Map<string, RenglonDeGasto[]>> {
  const porGasto = new Map<string, RenglonDeGasto[]>();
  if (billIds.length === 0) return porGasto;
  const { rows } = await client.query<FilaRenglon>(
    `SELECT bl.bill_id, bl.tipo_factor, bl.tax_rate::text, bl.valor_actos::text,
            bl.line_amount::text, bl.tax_amount::text
       FROM bill_lines bl
       JOIN bills b ON b.id = bl.bill_id
      WHERE b.entity_id = $1 AND bl.bill_id = ANY($2::uuid[])
      ORDER BY bl.bill_id, bl.line_number`,
    [entityId, [...billIds]]
  );
  for (const r of rows) {
    const lista = porGasto.get(r.bill_id) ?? [];
    lista.push({
      tipoFactor: r.tipo_factor as TipoFactor,
      tasa: r.tax_rate,
      valorActos: r.valor_actos,
      importe: r.line_amount,
      iva: r.tax_amount,
    });
    porGasto.set(r.bill_id, lista);
  }
  return porGasto;
}

/**
 * The tax summary of the CFDI each bill was born from, by provenance: the
 * pre-registration that created the bill keeps it in `bill_id`, at both doors.
 * Scoped by entity in the SQL; a bill with no pre-registration has no row.
 */
async function cfdiSummariesOf(
  client: pg.PoolClient,
  entityId: string,
  billIds: readonly string[]
): Promise<Map<string, CfdiTaxSummary>> {
  const byBill = new Map<string, CfdiTaxSummary>();
  if (billIds.length === 0) return byBill;
  const { rows } = await client.query<{ bill_id: string; tax_breakdown: CfdiTaxSummary }>(
    `SELECT p.bill_id, p.tax_breakdown
       FROM pre_registrations p
      WHERE p.entity_id = $1 AND p.document_type = 'bill' AND p.bill_id = ANY($2::uuid[])
        AND p.tax_breakdown IS NOT NULL`,
    [entityId, [...billIds]]
  );
  for (const r of rows) byBill.set(r.bill_id, r.tax_breakdown);
  return byBill;
}

/**
 * El IVA retenido de cada gasto, del CFDI que lo originó.
 *
 * NO HAY COLUMNA DE RETENCIÓN EN `bill_lines`: la 063 añadió la tasa, el tipo
 * de factor y el valor de los actos, no la retención. El único sitio donde el
 * dato está guardado es `xml_documents.total_iva_retenido`, y se llega por
 * `bills.cfdi_uuid` (la 037). Un gasto capturado a mano sin comprobante no
 * tiene ese puente y declara cero retenido, que es lo correcto: no consta.
 *
 * Se acota también por entidad en el JOIN porque un mismo CFDI puede estar
 * ingerido dos veces dentro del mismo inquilino cuando las dos partes son
 * entidades del grupo — el mismo motivo por el que `cfdiMetodoPagoByUuid` lo
 * hace en iva-cash-basis.
 */
async function retencionesDe(
  client: pg.PoolClient,
  entityId: string,
  billIds: readonly string[]
): Promise<Map<string, string>> {
  const porGasto = new Map<string, string>();
  if (billIds.length === 0) return porGasto;
  const { rows } = await client.query<{ bill_id: string; retenido: string }>(
    `SELECT b.id AS bill_id, COALESCE(x.total_iva_retenido, 0)::text AS retenido
       FROM bills b
       JOIN xml_documents x ON lower(x.cfdi_uuid) = lower(b.cfdi_uuid) AND x.entity_id = b.entity_id
      WHERE b.entity_id = $1 AND b.id = ANY($2::uuid[]) AND b.cfdi_uuid IS NOT NULL`,
    [entityId, [...billIds]]
  );
  for (const r of rows) porGasto.set(r.bill_id, r.retenido);
  return porGasto;
}

/**
 * What each bill has applied on `hasta` by vendor payments. Both ends of the
 * bridge are scoped, and the applications are the ones `gastosPagadosEnElMes`
 * counts, on the same days (`stoodOn`): a cheque that waits for its cashing
 * has paid nothing yet (MNE-001-559), cash on account pays the day it is
 * applied (MNE-001-679), and an application undone by then pays no more
 * (MNE-001-682), or, under `payment_month`, one undone at all (MNE-001-754).
 */
async function appliedThrough(
  client: pg.PoolClient,
  entityId: string,
  billIds: readonly string[],
  hasta: string,
  amend: boolean
): Promise<Map<string, string>> {
  const byBill = new Map<string, string>();
  if (billIds.length === 0) return byBill;
  const { rows } = await client.query<{ bill_id: string; applied: string }>(
    `SELECT pa.bill_id, SUM(pa.amount_applied)::text AS applied
       FROM payment_applications pa
       JOIN bills b ON b.id = pa.bill_id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      ${EVENT_DAYS}
      WHERE b.entity_id = $1 AND vp.entity_id = $1 AND pa.bill_id = ANY($2::uuid[])
        AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void'
        AND ${countsOn('$3::date', '$4::boolean')}
      GROUP BY pa.bill_id`,
    [entityId, [...billIds], hasta, amend]
  );
  for (const r of rows) byBill.set(r.bill_id, r.applied);
  return byBill;
}

/** MNE-001-910 · What one bill's CFDI withholds of IVA, and how much of it the vendor payments counted by a day had withheld. */
export interface WithheldVatStanding {
  /** In the functional currency, at the bill's rate. */
  whole: string;
  withheld: string;
}

/**
 * MNE-001-910 · The standing of each bill at the end of `through`, by the
 * readings the facts use: the CFDI's withholding, the applications whose money
 * had left by then (MNE-001-1370) and the cumulative that spreads one over the
 * other. For the bills the month booked and did not pay, which have no fact.
 */
export async function withheldVatStanding(
  client: pg.PoolClient,
  entityId: string,
  bills: ReadonlyArray<{ id: string; total_amount: string; exchange_rate: string }>,
  through: string,
  undoMonth: VendorUndoIvaMonth
): Promise<Map<string, WithheldVatStanding>> {
  const ids = bills.map((b) => b.id);
  const stated = await retencionesDe(client, entityId, ids);
  const { rows } = ids.length === 0 ? { rows: [] } : await client.query<{ bill_id: string; applied: string }>(
    `SELECT pa.bill_id, SUM(pa.amount_applied)::text AS applied
       FROM payment_applications pa
       JOIN bills b ON b.id = pa.bill_id
       JOIN vendor_payments vp ON vp.id = pa.payment_id
      ${withheldLateral('$4::boolean')}
      WHERE b.entity_id = $1 AND vp.entity_id = $1 AND pa.bill_id = ANY($2::uuid[])
        AND vp.journal_entry_id IS NOT NULL AND vp.status <> 'void'
        AND ${withheldBy('$3::date', '$4::boolean')}
      GROUP BY pa.bill_id`,
    [entityId, ids, through, undoMonth === 'payment_month']
  );
  const applied = new Map(rows.map((r) => [r.bill_id, r.applied]));
  return new Map(bills.map((b) => {
    const upTo = (amount: string): string => acumuladoDelDocumento(stated.get(b.id) ?? '0', amount, b.total_amount, b.exchange_rate);
    return [b.id, { whole: upTo(b.total_amount), withheld: upTo(applied.get(b.id) ?? '0') }];
  }));
}

/**
 * Todo lo que el mes declara, documento por documento.
 * The two notices about cheques (MNE-001-559) are at the end, from `checksToFlag`.
 *
 * Los avisos que salen de aquí son los que sólo se ven con la base delante:
 * el PUE acreditado al contabilizarse y sin un peso aplicado, el PUE cuyo IVA
 * espera su pago en 1135 al cierre del mes y el gasto cuyo tope aparcado deja
 * el IVA por debajo de lo que la proporción pedía.
 *
 * MNE-001-754 · `undoMonth` is the answer to `vendor_undo_iva_month`, which
 * the caller reads once (`readVendorUndoIvaMonth`). Under `payment_month`,
 * `apartFromLedger` names each bill whose IVA the papers count apart from the
 * ledger's 1130 that month; under `undo_month` it is empty.
 *
 * MNE-001-909 · `only: 'withheld'` reads the bills whose CFDI withheld IVA and
 * no other, and skips the notices about checks: the same facts for them, at
 * the cost of those bills alone.
 */
export async function hechosDelMes(
  client: pg.PoolClient,
  entityId: string,
  anio: number,
  mes: number,
  undoMonth: VendorUndoIvaMonth,
  only?: 'withheld'
): Promise<{
  hechos: HechoPagado[];
  hallazgos: Hallazgo[];
  apartFromLedger: ApartFromLedger[];
  /** MNE-001-1003 · The bills whose entry made them a third party's debt; the DIOT asks diot_third_party_vat about them. */
  thirdPartyBills: ReadonlySet<string>;
  /** MNE-001-1370 · What the month withheld, bill by bill, by the day its money left: what is remitted and declared. */
  withheldByMoney: WithheldByMoney[];
}> {
  const rango = rangoDelMes(anio, mes);
  const hallazgos: Hallazgo[] = [];
  const hechos: HechoPagado[] = [];
  const apartFromLedger: ApartFromLedger[] = [];
  const amend = undoMonth === 'payment_month';
  const answer = `${VENDOR_UNDO_IVA_MONTH_KEY} = ${undoMonth}`;

  const withheldOnly = only === 'withheld';
  const datedInMonth = await gastosDelMes(client, entityId, rango, withheldOnly);
  const paidInMonth = await gastosPagadosEnElMes(client, entityId, rango, amend, withheldOnly);
  const withheldRows = await withheldInMonth(client, entityId, rango, amend);
  const checks = withheldOnly ? [] : await checksToFlag(client, entityId, rango);
  // MNE-001-906: the month's bills whose IVA the ledger did not credit.
  // MNE-001-1189: and those reclassified as non-deductible by the month's end.
  const { whole: notCreditable, part: partlyCreditable, thirdParty: thirdPartyBills } = await vatNotCredited(
    client, entityId, [...new Set([...datedInMonth, ...paidInMonth, ...withheldRows, ...checks].map((g) => g.id))], rango.hasta
  );

  const byBill: FilaGasto[] = [];
  const byPayment: FilaGasto[] = [];
  const clasificado = new Map<string, MetodoPagoDecision>();

  const metodoDe = async (g: FilaGasto): Promise<MetodoPagoDecision> => {
    const ya = clasificado.get(g.id);
    if (ya) return ya;
    const d = await resolveBillMetodoPago(client, {
      id: g.id,
      entity_id: entityId,
      bill_number: g.bill_number,
      terms: g.terms,
      memo: g.memo,
    });
    clasificado.set(g.id, d);
    return d;
  };

  // What each bill parked in 1135, read once: the cap of a payment-month fact
  // and, for a PUE, what decides its event.
  const parked = new Map<string, Decimal>();
  const parkedOf = async (g: FilaGasto): Promise<Decimal> => {
    const known = parked.get(g.id);
    if (known) return known;
    const cap = new Decimal(await ivaStillParked(client, 'received', entityId, g.id));
    parked.set(g.id, cap);
    return cap;
  };

  // ONE EVENT PER BILL (MNE-001-491). A PUE that parked nothing (its IVA went
  // to 1130, it was paid in its own entry, or it has no IVA) is declared whole
  // in its bill month; every other bill by its payments, cap included. Both
  // lists ask this one predicate, so a bill can never be declared twice.
  // NOTE: the question is what the bill PARKED, not what is left (MNE-001-492).
  // A release does not lower the cap (its entry carries the payment as
  // source), but a credit note's entry does: read net, a parked PUE credited
  // in full by a note would fall back to its bill month and be declared whole
  // there, with IVA that never reached 1130. So a zero cap is asked again
  // without the notes.
  const events = new Map<string, HechoPagado['event']>();
  const eventOf = async (g: FilaGasto): Promise<HechoPagado['event']> => {
    const known = events.get(g.id);
    if (known) return known;
    // MNE-001-906: IVA that is not creditable is declared when it is paid, never by the bill's month.
    if (notCreditable.has(g.id)) {
      await metodoDe(g);
      events.set(g.id, 'payment');
      return 'payment';
    }
    const parkedNothing =
      (await parkedOf(g)).isZero() &&
      new Decimal(
        await ivaStillParked(client, 'received', entityId, g.id, { beforeCreditNotes: true })
      ).isZero();
    const event = (await metodoDe(g)).metodo === 'PUE' && parkedNothing ? 'bill' : 'payment';
    events.set(g.id, event);
    return event;
  };

  const waiting: FilaGasto[] = [];
  for (const g of datedInMonth) {
    if ((await eventOf(g)) === 'bill') byBill.push(g);
    else if (clasificado.get(g.id)!.metodo === 'PUE' && !notCreditable.has(g.id)) waiting.push(g);
  }
  for (const g of paidInMonth) {
    if ((await eventOf(g)) === 'payment') byPayment.push(g);
  }

  // ── El PUE que espera: su IVA sigue en 1135 al cierre de su mes ────────
  // Nada se retiene por él: la DIOT ya declara sólo lo pagado. El aviso dice
  // por qué el gasto no está, o no está entero, y qué le toca a su emisor.
  const applied = await appliedThrough(client, entityId, waiting.map((g) => g.id), rango.hasta, amend);
  for (const g of waiting) {
    const paid = new Decimal(applied.get(g.id) ?? '0');
    if (paid.greaterThanOrEqualTo(g.total_amount)) continue;
    hallazgos.push({
      codigo: 'DIOT-PUE-ESPERA-PAGO',
      severidad: 'aviso',
      documentId: g.id,
      documentNumber: g.bill_number,
      mensaje:
        `El gasto ${g.bill_number} es PUE (método leído de: ${clasificado.get(g.id)!.origin}) y su IVA ` +
        `espera el pago en la 1135: al cierre del mes tiene aplicado ${q(paid)} de ` +
        `${q(new Decimal(g.total_amount))}, y la DIOT sólo declara lo pagado. Sin pagar pasado su mes de ` +
        `emisión (el 17 del mes siguiente si el emisor es del sector financiero), la regla 2.7.1.39 ` +
        `hace que su emisor lo sustituya por un CFDI PPD.`,
    });
  }

  const ids = [...byBill.map((g) => g.id), ...byPayment.map((g) => g.id)];
  const renglones = await renglonesDe(client, entityId, ids);
  const summaries = await cfdiSummariesOf(client, entityId, ids);
  const retenciones = await retencionesDe(client, entityId, [...new Set([...ids, ...withheldRows.map((g) => g.id)])]);
  const withheldOf = (id: string): string => retenciones.get(id) ?? '0';
  const advances = await advancesAppliedInMonth(
    client, entityId, byPayment.filter((g) => !new Decimal(withheldOf(g.id)).isZero()).map((g) => g.id), rango, amend
  );
  // MNE-001-1370: never more than the month's own part, which an undo of another payment can lower.
  const onAdvances = (g: FilaGasto, whole: string): WithheldOnAdvance[] => {
    let left = Decimal.max(0, whole);
    return (advances.get(g.id) ?? []).flatMap((a): WithheldOnAdvance[] => {
      const amount = Decimal.min(left, acumuladoDelDocumento(withheldOf(g.id), a.applied, g.total_amount, g.exchange_rate));
      left = left.minus(amount);
      return amount.isZero() ? [] : [{
        period: a.period, amount: q(amount), parked: q(Decimal.min(amount, a.parked)), paidOn: a.paid_on, appliedOn: a.applied_on, reused: a.reused,
      }];
    });
  };

  const arma = (
    g: FilaGasto,
    event: HechoPagado['event'],
    porcion: PorcionPagada,
    ivaPagado: string,
    nonCreditableVat = q(new Decimal(0))
  ): HechoPagado => {
    const withheld = porcionDelDocumento(withheldOf(g.id), porcion);
    return {
      billId: g.id,
      billNumber: g.bill_number,
      vendorId: g.vendor_id,
      metodo: clasificado.get(g.id)!,
      event,
      ivaCabecera: g.tax_amount,
      ivaPagado,
      ivaRetenido: withheld,
      withheldOnAdvances: event === 'payment' ? onAdvances(g, withheld) : [],
      withheldParked: q(new Decimal(event === 'payment' ? g.withheld_parked ?? '0' : '0')),
      nonCreditableVat,
      // Under payment_month the papers take nothing out, so nothing undone is traced.
      undoneInMonth: q(new Decimal(amend ? '0' : g.undone_in_month ?? '0')),
      porcion,
      renglones: linesToSplit(renglones.get(g.id) ?? [], g.tax_amount, summaries.get(g.id)),
    };
  };

  // ── El gasto: un PUE sin IVA aparcado, entero en su mes ────────────────
  for (const g of byBill) {
    const metodo = clasificado.get(g.id)!;
    const porcion: PorcionPagada = {
      aplicadoPrevio: '0',
      aplicadoAhora: g.total_amount,
      totalDocumento: g.total_amount,
      tasaCambio: g.exchange_rate,
    };
    const ivaPagado = acumuladoDelDocumento(
      g.tax_amount,
      g.total_amount,
      g.total_amount,
      g.exchange_rate
    );

    // El PUE declara «pagado en una sola exhibición», y el mayor le creyó:
    // el IVA fue directo a 1130 al contabilizar. Si además resulta que no se
    // le ha aplicado un peso, el IVA se acredita antes de pagarse, y quien
    // firma tiene derecho a saberlo antes de firmar. El aviso dice lo que
    // pasó; no supone que el método esté mal (MNE-001-491).
    if (new Decimal(g.amount_paid || '0').lessThanOrEqualTo(0)) {
      hallazgos.push({
        codigo: 'DIOT-PUE-SIN-PAGO',
        severidad: 'aviso',
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje:
          `El gasto ${g.bill_number} es PUE (método leído de: ${metodo.origin}) y su IVA fue a la ` +
          `1130 al contabilizarlo, así que entra completo en la DIOT de este mes; pero no tiene ` +
          `ningún pago aplicado: su IVA se está acreditando antes de pagarse.`,
      });
    }
    hechos.push(arma(g, 'bill', porcion, ivaPagado));
  }

  // ── The payment: what the month moved, capped by what the bill parked ──
  // Signed (MNE-001-682): a month that undid more than it applied gives back
  // the difference of the same two cumulatives, so the months still add up to
  // the bill.
  for (const g of byPayment) {
    const hastaFin = g.aplicado_hasta_fin ?? '0';
    const hastaInicio = g.aplicado_hasta_inicio ?? '0';
    const porcion: PorcionPagada = {
      aplicadoPrevio: hastaInicio,
      aplicadoAhora: q(new Decimal(hastaFin).minus(hastaInicio)),
      totalDocumento: g.total_amount,
      tasaCambio: g.exchange_rate,
    };

    // El tope de lo que este documento APARCÓ. Un gasto contabilizado antes
    // de que existiera el IVA en flujo mandó su IVA directo a 1130 y no
    // aparcó nada: su tope es cero y su pago no acredita nada por segunda vez.
    // MNE-001-681: plus what a VAT reclass left creditable, which the earlier payments' cumulative counts.
    const aparcado = (await parkedOf(g)).plus(await vatKeptCreditableByReclass(client, entityId, g.id));

    // Se topan los ACUMULADOS y se restan después, no al revés: topar el
    // tramo dejaría que la suma de los meses superase lo aparcado.
    // MNE-001-1031: a split meal's are the pro rata of the share it parked, in
    // cents, as its payments released them (`ivaReclassificationsFor`).
    const share = partlyCreditable.get(g.id);
    // MNE-001-1189: a bill reclassified as non-deductible may still hold VAT in 1135 for its cap; none is creditable.
    const capped = (applied: string): Decimal => notCreditable.has(g.id) ? new Decimal(0) :
      Decimal.min(new Decimal(share
        ? ivaToReclassify({ ivaTotal: share, documentTotal: g.total_amount, priorApplied: '0', appliedNow: applied }, RELEASE_DECIMALS)
        : acumuladoDelDocumento(g.tax_amount, applied, g.total_amount, g.exchange_rate)), aparcado);
    // MNE-001-1325: less what its applications left in 1135 because the bill had no document (LIVA art. 5o. fr. II).
    const credited = (applied: string, held = '0'): Decimal => Decimal.max(capped(applied).minus(held), 0);
    const ivaPagado = credited(hastaFin, g.held_hasta_fin).minus(credited(hastaInicio, g.held_hasta_inicio));
    const undocumented = capped(hastaFin).minus(capped(hastaInicio)).minus(ivaPagado);
    if (undocumented.greaterThan(0)) {
      hallazgos.push({
        codigo: 'DIOT-VAT-WITHOUT-DOCUMENT',
        severidad: 'aviso',
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje: {
          key: g.vat_document_on ? 'diot.finding.vat_document_late' : 'diot.finding.vat_without_document',
          params: { billNumber: g.bill_number, iva: q(undocumented), date: g.vat_document_on ?? '', policy: LATE_INVOICE_VAT_KEY },
        },
      });
    }

    const sinTope = new Decimal(porcionDelDocumento(g.tax_amount, porcion));
    // MNE-001-906: nothing was parked because nothing is creditable; the month's share of the
    // header IVA is what the month paid and may not credit.
    const marked = notCreditable.has(g.id);
    if (marked && !sinTope.isZero()) {
      hallazgos.push({
        codigo: 'DIOT-IVA-NOT-CREDITABLE',
        severidad: 'aviso',
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje: {
          // MNE-001-1003: a third party's bill says so, and that the DIOT asks diot_third_party_vat about it.
          key: thirdPartyBills.has(g.id) ? 'diot.finding.vat_not_creditable_third_party' : 'diot.finding.vat_not_creditable',
          params: { billNumber: g.bill_number, iva: q(sinTope) },
        },
      });
    }
    // MNE-001-908: the part of the month's share a split meal parked nothing for is not creditable either.
    const notParked = partlyCreditable.has(g.id) ? Decimal.max(sinTope.minus(ivaPagado).minus(undocumented), 0) : null;
    if (notParked && !notParked.isZero()) {
      hallazgos.push({
        codigo: 'DIOT-IVA-NOT-CREDITABLE',
        severidad: 'aviso',
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje: {
          key: 'diot.finding.vat_partly_not_creditable',
          params: { billNumber: g.bill_number, iva: q(notParked), credited: q(ivaPagado) },
        },
      });
    }
    if (!marked && !notParked && sinTope.greaterThan(ivaPagado.plus(undocumented))) {
      hallazgos.push({
        codigo: 'DIOT-TOPE-APARCADO',
        severidad: 'aviso',
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje:
          `El gasto ${g.bill_number} pagó una proporción que valdría ${q(sinTope)} de IVA ` +
          `acreditable, pero sólo tiene ${q(aparcado)} aparcado en 1135 y el mes declara ` +
          `${q(ivaPagado)}. Suele significar que el gasto se contabilizó antes de que el IVA ` +
          `en flujo existiera: su IVA ya se acreditó cuando llegó la factura.`,
      });
    }

    // MNE-001-754 · Under payment_month a bill kept only because the ledger
    // moved declares nothing: no zero row in the DIOT, no zero contribution.
    if (!new Decimal(hastaFin).equals(hastaInicio)) {
      hechos.push(arma(g, 'payment', porcion, q(ivaPagado), marked ? q(sinTope) : q(undocumented.plus(notParked ?? 0))));
    }

    const undone = new Decimal(g.undone_from_before ?? '0');
    const later = amend ? new Decimal(g.undone_later ?? '0') : new Decimal(0);
    if (undone.greaterThan(0)) {
      hallazgos.push({
        codigo: 'DIOT-PAYMENT-UNDONE',
        severidad: 'aviso',
        politica: VENDOR_UNDO_IVA_MONTH_KEY,
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje: amend
          ? `Bill ${g.bill_number}: this month undid ${q(undone)} of vendor payments applied to it (unapplied or ` +
            `reversed), which had counted since ${g.counted_since ?? rango.desde}. Under ${answer} the month does ` +
            `not take them out, and the month they counted in no longer counts them, as if the application had ` +
            `never existed: if that month's return was filed with them, it needs an amended one (CFF art. 32). The ` +
            `ledger took them out this month, and the IVA workpaper's tie-out names it.`
          : `Bill ${g.bill_number}: this month undid ${q(undone)} of vendor payments applied to it (unapplied or ` +
            `reversed), which had counted since ${g.counted_since ?? rango.desde}. Under ${answer} the month takes ` +
            `them out, as the ledger did, and declares ${q(ivaPagado)} of IVA for the bill; the month they counted ` +
            `in keeps what it declared. If the application should never have existed (the money never left, or it ` +
            `paid another bill), the return of that month may need an amended one instead (CFF art. 32).`,
      });
    }
    if (later.greaterThan(0)) {
      hallazgos.push({
        codigo: 'DIOT-PAYMENT-UNDONE',
        severidad: 'aviso',
        politica: VENDOR_UNDO_IVA_MONTH_KEY,
        documentId: g.id,
        documentNumber: g.bill_number,
        mensaje:
          `Bill ${g.bill_number}: ${q(later)} of vendor payments applied to it this month were undone later, from ` +
          `${g.first_undone_on ?? rango.hasta}. Under ${answer} this month no longer counts them, as if the ` +
          `application had never existed, and declares ${q(ivaPagado)} of IVA for the bill: if this month's return ` +
          `was filed with them, it needs an amended one (CFF art. 32). The ledger credited them this month and took ` +
          `them out on the day of the undo.`,
      });
    }
    if (amend) {
      const ledgerIva = credited(g.ledger_hasta_fin ?? '0', g.ledger_held_fin).minus(credited(g.ledger_hasta_inicio ?? '0', g.ledger_held_inicio));
      const apart = ivaPagado.minus(ledgerIva);
      if (!apart.isZero()) {
        const parts = [
          ...(later.greaterThan(0)
            ? [`the papers do not count ${q(later)} applied this month and undone from ${g.first_undone_on ?? rango.hasta}, which the ledger credited this month`]
            : []),
          ...(undone.greaterThan(0)
            ? [`the ledger took out this month ${q(undone)} undone here, counted since ${g.counted_since ?? rango.desde}, which the papers count in no month`]
            : []),
        ];
        apartFromLedger.push({
          billId: g.id,
          billNumber: g.bill_number,
          iva: q(apart),
          text:
            `bill ${g.bill_number} (${answer}: ${parts.join(', and ')}, as if the application had never existed: ` +
            `the return of the month it counted in needs an amended one if it was filed with it, CFF art. 32)`,
        });
      }
    }
  }

  // ── The cheque: what the month does not credit yet, or credited early ──
  // Notices only. Waiting for the cashing never underpays, and a cheque
  // credited before its cashing keeps that month: the past is not rewritten.
  // A bill declared by its own entry is not dated by its payments at all.
  for (const c of checks) {
    if ((await eventOf(c)) !== 'payment' || notCreditable.has(c.id)) continue;
    const iva = acumuladoDelDocumento(c.tax_amount, c.applied, c.total_amount, c.exchange_rate);
    hallazgos.push(
      c.cashed_on === null
        ? {
            codigo: 'DIOT-CHEQUE-NOT-CASHED',
            severidad: 'aviso',
            documentId: c.id,
            documentNumber: c.bill_number,
            mensaje:
              `El cheque ${c.label} del ${c.signed_on} se aplicó el ${c.applied_on} por ${q(new Decimal(c.applied))} al gasto ` +
              `${c.bill_number} y no tiene cobro registrado: su IVA (${iva}) sigue en la 1135 y ningún mes ` +
              `lo acredita hasta que el banco lo cobre. Registra el cobro con \`bank check reconcile\`.`,
          }
        : {
            codigo: 'DIOT-CHEQUE-CREDITED-BEFORE-CASHING',
            severidad: 'aviso',
            documentId: c.id,
            documentNumber: c.bill_number,
            mensaje:
              `El cheque ${c.label} del ${c.signed_on} se aplicó el ${c.applied_on} al gasto ${c.bill_number} y su póliza acreditó ` +
              `el IVA ese día, pero el banco lo cobró el ${c.cashed_on}: el pago con cheque se da por hecho ` +
              `el día del cobro, así que ese IVA (${iva}) corresponde al mes ${c.cashed_on.slice(0, 7)}. Este ` +
              `mes lo conserva, como lo hizo el mayor; si su declaración ya se presentó con él, puede ` +
              `requerir una complementaria.`,
          }
    );
  }

  // ── What the month withheld: by the day the money left (MNE-001-1370) ──
  // A bill declared whole by its own entry withholds with it, as its acts do.
  const withheldByMoney: WithheldByMoney[] = [];
  const withholds = (g: FilaGasto, amount: string, reused: string): void => {
    if (new Decimal(amount).isZero()) return;
    withheldByMoney.push({ billId: g.id, billNumber: g.bill_number, vendorId: g.vendor_id, method: clasificado.get(g.id)!, amount, reused });
  };
  for (const h of hechos.filter((x) => x.event === 'bill')) withholds(byBill.find((g) => g.id === h.billId)!, h.ivaRetenido, q(new Decimal(0)));
  for (const g of withheldRows) {
    if ((await eventOf(g)) !== 'payment') continue;
    const upTo = (applied: string): string => acumuladoDelDocumento(withheldOf(g.id), applied, g.total_amount, g.exchange_rate);
    withholds(g, q(new Decimal(upTo(g.withheld_through)).minus(upTo(g.withheld_before))), upTo(g.reused));
  }

  return { hechos, hallazgos, apartFromLedger, thirdPartyBills, withheldByMoney };
}
