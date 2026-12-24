import Decimal from 'decimal.js';
import type pg from 'pg';
import { resolveInvoiceMetodoPago } from '../accounting/iva-cash-basis.js';
import type { UnstatedSale } from './unstated-sales.js';
import { monthsFiledBefore } from './filed-returns.js';
import { saleSources } from './sale-sources.js';
import { zoneForEntity } from '../policy/today.js';
import { textIn } from '../../utils/errors.js';
import {
  desglosarDocumento,
  desgloseCero,
  porcionDelDocumento,
  sumarDesgloses,
  type Desglose,
  type Hallazgo,
  type PorcionPagada,
  type RangoDelMes,
  type RenglonDeGasto,
} from '../sat/diot/index.js';
import type { DocumentContribution, UncausedRestitution } from './iva-workpaper.js';
import { queryIssuedCreditNoteEntriesInRange, type IssuedCreditNoteEntryRow } from '../reporting/report-service.js';

// ============================================================
// THE ISSUED CREDIT NOTES OF THE IVA WORKPAPER (MNE-001-565, #799)
//
// LIVA art. 7: whoever grants a return, discount or bonus deducts it from the
// value of its acts «en la siguiente o siguientes declaraciones de pago del mes
// de calendario que corresponda», once the document states that the IVA was
// restituted (second paragraph; RLIVA art. 24): the issued credit note. So the
// charged side takes each note out by what its own entry (`source_type =
// 'credit_note'`) moved on 2120, read from that entry, never recomputed.
//
// IN THE MONTH THE MONEY IS GIVEN BACK (MNE-001-1308). RLIVA art. 24: the
// deduction waits until the price, advance or deposit has effectively been
// returned to the buyer, or the obligation to return it ends, and a discount
// goes when it is effectively applied. The finding quotes the article.
//
//   · What the note lowered of a sale still owed on its day: its own month.
//     The discount was applied and that money never arrived. So too, from that
//     day, when a receipt is undone and the invoice is owed again.
//   · The rest was collected, so the customer is owed it: the month it is
//     refunded (`credit-note refund record`) or applied to another invoice
//     (`applied_on`), in the share each one gives back. One undone comes back
//     in the month of the undo. Until then the paper names it as IVA to
//     restitute, and the entry, which does not move, is named in the tie-out.
//   · A month filed before this rule keeps the notes it subtracted
//     (`RESTITUTION_RULE_SINCE`): named, never moved nor subtracted twice.
//
// And, as before:
//
//   · Its IVA is what the entry debited to `iva_trasladado`. A note on a PPD
//     invoice debits 2125 instead (`postCreditNoteEntry`): that IVA was never
//     caused (LIVA art. 1-B), so the note restitutes nothing and only lowers
//     what the later collection releases. The share counted is the part whose
//     IVA left 2120: the whole note on PUE or with no invoice, that debit over
//     the IVA on PPD (what the invoice no longer had parked, MNE-001-575), and nothing for a PPD note with no IVA,
//     whose base the collections already leave out.
//   · Its split by rate is its invoice's, as a portion of it, the way a partial
//     collection is split, then negated. A note with no invoice is one line of
//     its own subtotal and IVA, at the rate they state. When its IVA is off its invoice's proportion the
//     base is an assumption, and IVA-WP-CREDIT-NOTE-SPLIT-ASSUMED says so.
//   · An `anticipo` note is no return: it is the TipoRelacion 07 egreso of
//     Apéndice 6, procedure A. Its IVA leaves the month all the same, because
//     the advance caused it when collected and the final invoice counts whole,
//     exactly as `receipt apply` cancels a receipt's advance (MNE-001-423).
//   · A cancelled note (status `void`, or its entry reversed) counts in no
//     month, as a reversal of money that never arrived (MNE-001-518, rule 2):
//     each month its entry or its mirror moved 2120 names it in the tie-out,
//     and its own month names the amended return (CFF art. 32).
//   · A note on a PPD invoice whose entry debited 2125 more than the invoice
//     still had parked on the note's day (MNE-001-566; the IVA of what it
//     still owed) was posted before the posting split it: the excess is IVA
//     already caused, yet it left 2125, where nothing of it was parked, and
//     stays in 2120. The paper subtracts nothing of it and
//     IVA-WP-CREDIT-NOTE-AFTER-COLLECTION names the note; its entry stands
//     (NIF B-1). A note that takes the excess from 2120 counts it above.
//   · What a note restituted from a receipt later reversed as never
//     collected (MNE-001-583, #814) was never caused (LIVA art. 1-B, the
//     paper's rule 2 of MNE-001-518), so it restitutes nothing (art. 7): the
//     share counted leaves it out, and the tie-out names it. Its month's
//     amended return is named by IVA-WP-RECEIPT-REVERSED.
// ============================================================

/** One cancelled note's share of the charged side's gap with the ledger. */
export interface NoteGapCause {
  amount: Decimal;
  text: string;
}

export interface IssuedCreditNotesOfRange {
  contributions: DocumentContribution[];
  breakdown: Desglose;
  notSubject: Decimal;
  /** MNE-001-1306 · the base each note takes out of an invoice's lines that never said their regime. Negative. */
  unstated: UnstatedSale[];
  findings: Hallazgo[];
  causes: NoteGapCause[];
}

type NoteRow = IssuedCreditNoteEntryRow;

const q4 = (d: Decimal.Value): string => new Decimal(d).toFixed(4);
const CENT = new Decimal('0.01');

/**
 * MNE-001-1308 · A month whose return in force was filed before this day was
 * read by the paper that subtracted a note whole in the month of its entry, so
 * its notes stay there (`monthsFiledBefore`); the record of a filed return
 * keeps its totals, not the notes behind them. An amended return filed since
 * reads its month by the rule below.
 */
export const RESTITUTION_RULE_SINCE = '2026-12-25';

/** A split with every box's sign turned: a subtraction from its side of the paper. */
export function negated(d: Desglose): Desglose {
  const box = (c: { base: string; iva: string }) => ({ base: q4(new Decimal(c.base).negated()), iva: q4(new Decimal(c.iva).negated()) });
  return {
    tasa16: box(d.tasa16), tasa8: box(d.tasa8), tasa0: box(d.tasa0), exento: box(d.exento), notSubject: box(d.notSubject),
    otras: d.otras.map((o) => ({ etiqueta: o.etiqueta, ...box(o) })),
  };
}

/**
 * Every issued note the paper of the range reads: its entry or its mirror is dated there, or it had something left
 * to give back. Scoped by entity throughout.
 * MNE-001-623: the statement is the report layer's (T14 · #101), read on the paper's client.
 */
async function notesOfRange(client: pg.PoolClient, entityId: string, range: RangoDelMes): Promise<NoteRow[]> {
  return queryIssuedCreditNoteEntriesInRange(entityId, range.desde, range.hasta, await zoneForEntity(entityId, client), client);
}

/**
 * The rate of a note with no invoice, when its own figures state it: 0 with no
 * IVA, 16 or 8 within a cent. Otherwise null, and `desglose.ts` measures it.
 */
function rateOf(subtotal: string, tax: string): string | null {
  const t = new Decimal(tax);
  if (t.isZero()) return '0';
  return ['16', '8'].find((r) => new Decimal(subtotal).times(r).dividedBy(100).minus(t).abs().lessThanOrEqualTo(CENT)) ?? null;
}

const inRange = (d: string | null, range: RangoDelMes): boolean => d !== null && d >= range.desde && d <= range.hasta;

/**
 * A note on a PPD invoice whose entry debited 2125 beyond the IVA of what the
 * invoice still owed on the note's day (`owed`), at the invoice's IVA over its
 * total, valued at the invoice's rate. Null when the debit fits.
 */
function afterCollection(n: NoteRow): Hallazgo | null {
  const owed = Decimal.max(new Decimal(n.owed ?? (n.invoice_total as string)), 0);
  const invoiceTotal = new Decimal(n.invoice_total as string);
  // MNE-001-955 part 2: owed is in the invoice's currency and the debit in the books'; 2125 parked it at the invoice's rate.
  const stillParked = invoiceTotal.isZero()
    ? new Decimal(0)
    : owed.times(n.invoice_tax as string).dividedBy(invoiceTotal).times(n.invoice_rate ?? 1);
  const debited = new Decimal(n.parked);
  const excess = debited.minus(stillParked);
  if (!excess.greaterThan(CENT)) return null;
  return {
    codigo: 'IVA-WP-CREDIT-NOTE-AFTER-COLLECTION',
    severidad: 'aviso',
    documentId: n.id,
    documentNumber: n.credit_note_number,
    mensaje:
      `La nota de crédito ${n.credit_note_number} del ${n.entry_date} (${q4(n.total_amount)}, de IVA ${q4(n.tax_amount)}) ` +
      `es sobre la factura PPD ${n.invoice_number}, que ese día tenía ${q4(owed)} sin cobrar, con ${q4(stillParked)} ` +
      `de IVA aparcado en 2125. Su póliza ${n.entry_number} cargó ${q4(debited)} a 2125: ${q4(excess)} de IVA ya ` +
      `causado salió de donde no estaba aparcado y sigue en 2120, así que el papel no lo resta del trasladado. La ` +
      `póliza se queda como está (NIF B-1): revisa la nota y las casillas antes de declarar.`,
  };
}

/** A cancelled note, named in each month its entries moved 2120 (amount: what the paper misses against the ledger). */
function cancelledCause(n: NoteRow, range: RangoDelMes): NoteGapCause | null {
  const ownHere = inRange(n.entry_date, range);
  const mirrorHere = inRange(n.mirror_date, range);
  const iva = new Decimal(n.iva);
  const amount = (ownHere ? iva : new Decimal(0)).minus(mirrorHere ? iva : 0);
  if (amount.abs().lessThan(CENT)) return null;
  const entries = [
    ...(ownHere ? [`su póliza ${n.entry_number} del ${n.entry_date}`] : []),
    ...(mirrorHere ? [`el espejo ${n.mirror_number} del ${n.mirror_date}`] : []),
  ].join(' y ');
  const how = n.mirror_number ? `reversada el ${n.mirror_date}` : 'anulada';
  return {
    amount,
    text:
      `la nota de crédito ${n.credit_note_number}, ${how}, no cuenta en ningún mes: ${entries} mueve el IVA trasladado` +
      (ownHere && !mirrorHere
        ? '; si la declaración de este mes ya se presentó restándola, se corrige con una complementaria (CFF art. 32)'
        : ''),
  };
}

/** A note as RLIVA art. 24 counts it: how much of it, in its own currency, was given back before the range and by its end. */
interface GivenBack {
  /** What of the note's total took caused IVA out of 2120: all the paper may ever subtract of it. */
  cap: Decimal;
  before: Decimal;
  end: Decimal;
}

/**
 * MNE-001-1308 · What the note lowered of a sale still owed is given back when
 * it is issued: that money never arrived. The same once its invoice is owed
 * again, because a receipt was undone or taken back. The rest is money the
 * customer paid, given back when it is refunded or applied to an invoice.
 *
 * On a PPD invoice the note's entry already split it: what it took from 2125
 * was never caused, so only the share it took from 2120 (`caused`) counts.
 */
function givenBack(n: NoteRow, caused: Decimal, counted: Decimal, range: RangoDelMes): GivenBack {
  const total = new Decimal(n.total_amount);
  const cap = total.times(counted);
  const uncaused = total.times(new Decimal(1).minus(caused));
  const by = (owed: string | null, own: string, other: string, refunded: string): Decimal =>
    Decimal.min(cap, Decimal.min(total, Decimal.max(n.owed ?? 0, owed ?? 0, own, uncaused).plus(other).plus(refunded)).minus(uncaused));
  return {
    cap,
    before: n.entry_date < range.desde ? by(n.owed_before, n.own_before, n.other_before, n.refunded_before) : new Decimal(0),
    end: by(n.owed_end, n.own_end, n.other_end, n.refunded_end),
  };
}

export async function issuedCreditNotesOfRange(
  client: pg.PoolClient,
  entityId: string,
  range: RangoDelMes,
  uncaused: ReadonlyMap<string, readonly UncausedRestitution[]> = new Map()
): Promise<IssuedCreditNotesOfRange> {
  const out: IssuedCreditNotesOfRange = {
    contributions: [], breakdown: desgloseCero(), notSubject: new Decimal(0), unstated: [], findings: [], causes: [],
  };
  const rows = await notesOfRange(client, entityId, range);
  if (rows.length === 0) return out;
  const sources = await saleSources(client, entityId, [...new Set(rows.flatMap((n) => (n.invoice_id ? [n.invoice_id] : [])))]);
  const filedMonths = await monthsFiledBefore(client, entityId, 'iva_monthly', RESTITUTION_RULE_SINCE);
  const pending: Array<{ n: NoteRow; iva: Decimal }> = [];
  for (const n of rows) {
    if (n.status === 'void' || n.mirror_number !== null) {
      const cause = cancelledCause(n, range);
      if (cause) out.causes.push(cause);
      continue;
    }
    if (n.entry_date > range.hasta) continue;
    const ownHere = inRange(n.entry_date, range);
    const method = n.invoice_id
      ? (await resolveInvoiceMetodoPago(client, {
          id: n.invoice_id, invoice_number: n.invoice_number ?? undefined, cfdi_uuid: n.cfdi_uuid, terms: n.terms, memo: n.memo, entity_id: entityId,
        })).metodo
      : 'PUE';
    // MNE-001-583: a PUE invoice's IVA counted when issued, whatever its receipts did.
    const never = method === 'PPD' ? (uncaused.get(n.id) ?? []) : [];
    if (ownHere) {
      for (const u of never) {
        out.causes.push({
          amount: u.amount,
          text:
            `la nota de crédito ${n.credit_note_number} restituyó ${q4(u.amount)} de IVA que el cobro ${u.paymentNumber}, ` +
            `reversado como no cobrado el ${u.reversedOn}, nunca causó: el papel no lo resta (LIVA arts. 1-B y 7; ver IVA-WP-RECEIPT-REVERSED)`,
        });
      }
    }
    const iva = never.reduce((s, u) => s.minus(u.amount), new Decimal(n.iva));
    const tax = new Decimal(n.tax_amount);
    const shareOf = (vat: Decimal.Value): Decimal =>
      method === 'PUE' ? new Decimal(1) : tax.greaterThan(0) ? new Decimal(vat).dividedBy(tax) : new Decimal(0);
    if (ownHere && method === 'PPD' && n.invoice_id) {
      const warning = afterCollection(n);
      if (warning) out.findings.push(warning);
    }
    if (!shareOf(iva).greaterThan(0)) continue;

    const rule = givenBack(n, shareOf(n.iva), shareOf(iva), range);
    const { cap } = rule;
    const filedOn = filedMonths.get(n.entry_date.slice(0, 7));
    // A note that applies an advance to its sale gives nothing back: it goes in its own month.
    const whole = n.type === 'anticipo' || filedOn !== undefined;
    const before = whole ? (ownHere ? new Decimal(0) : cap) : rule.before;
    const end = whole ? cap : rule.end;
    const ivaOf = (counted: Decimal): Decimal => (counted.equals(cap) ? iva : iva.times(counted).dividedBy(cap).toDecimalPlaces(2));
    if (filedOn !== undefined && n.type !== 'anticipo' && !rule.end.minus(rule.before).equals(end.minus(before))) {
      out.findings.push({
        codigo: 'IVA-WP-CREDIT-NOTE-FILED-MONTH',
        severidad: 'aviso',
        documentId: n.id,
        documentNumber: n.credit_note_number,
        mensaje: {
          key: 'filing.workpaper.iva.finding_note_filed_month',
          params: { note: n.credit_note_number, date: n.entry_date, iva: iva.toFixed(2), month: n.entry_date.slice(0, 7), filedOn },
        },
      });
    }
    if (end.lessThan(cap)) pending.push({ n, iva: iva.minus(ivaOf(end)) });

    // The month's own share, and its sign: an application or a refund undone gives it back to the month of the undo.
    const now = end.minus(before);
    const ivaNow = ivaOf(end).minus(ivaOf(before));
    const gap = (ownHere ? iva : new Decimal(0)).minus(ivaNow);
    if (gap.abs().greaterThanOrEqualTo(CENT)) {
      out.causes.push({
        amount: gap,
        // The frame of the tie-out is Spanish prose until MNE-001-837 keys it, so its causes join it in Spanish.
        text: textIn(ownHere
          ? { key: 'filing.workpaper.iva.cause_note_waits', params: { note: n.credit_note_number, entry: n.entry_number, date: n.entry_date } }
          : {
              key: 'filing.workpaper.iva.cause_note_given_back',
              params: { note: n.credit_note_number, entry: n.entry_number, date: n.entry_date, way: now.isNegative() ? 'back' : 'out' },
            }, 'es'),
      });
    }
    if (now.isZero()) continue;
    const undone = now.isNegative();

    const source = n.invoice_id ? sources.get(n.invoice_id) : undefined;
    const lines: RenglonDeGasto[] = source?.lines ??
      [{ tipoFactor: 'tasa', tasa: rateOf(n.subtotal, n.tax_amount), valorActos: n.subtotal, importe: n.subtotal, iva: n.tax_amount }];
    const portion: PorcionPagada = {
      aplicadoPrevio: q4(undone ? end : before),
      aplicadoAhora: q4(now.abs()),
      totalDocumento: n.invoice_id ? (n.invoice_total as string) : n.total_amount,
      tasaCambio: n.invoice_id ? (n.invoice_rate ?? '1') : '1',
    };
    const r = desglosarDocumento({
      documentId: n.id,
      documentNumber: n.invoice_number ? `${n.invoice_number} (nota de crédito ${n.credit_note_number})` : n.credit_note_number,
      renglones: lines,
      ivaCabecera: n.invoice_id ? (n.invoice_tax as string) : n.tax_amount,
      ivaPagado: q4(ivaNow.abs()),
      porcion: portion,
      politicaBaseExenta: 'exigir_base',
      documentKind: 'invoice',
    });
    out.findings.push(...r.hallazgos);
    const split = undone ? r.desglose : negated(r.desglose);
    const signed = (amount: string): Decimal => new Decimal(porcionDelDocumento(amount, portion)).times(undone ? 1 : -1);
    const notSubject = signed(source?.notSubject ?? '0');
    out.breakdown = sumarDesgloses(out.breakdown, split);
    out.notSubject = out.notSubject.plus(notSubject);
    if (source?.unstated) {
      out.unstated.push({ invoiceNumber: n.invoice_number as string, lines: source.unstated.lines, base: signed(source.unstated.base) });
    }
    if (n.invoice_id) {
      const expected = new Decimal(n.invoice_tax as string).times(portion.aplicadoAhora).dividedBy(n.invoice_total as string);
      if (expected.minus(ivaNow.abs()).abs().greaterThan(CENT)) {
        out.findings.push({
          codigo: 'IVA-WP-CREDIT-NOTE-SPLIT-ASSUMED',
          severidad: 'aviso',
          documentId: n.id,
          documentNumber: n.credit_note_number,
          mensaje:
            `La nota de crédito ${n.credit_note_number} restituye ${q4(ivaNow.abs())} de IVA y su factura ${n.invoice_number} ` +
            `daría ${q4(expected)} en la misma proporción: la nota no guarda las tasas de sus conceptos, así que su base ` +
            `se repartió en las proporciones de la factura. Revisa las casillas antes de declarar.`,
        });
      }
    }
    out.contributions.push({
      documentId: n.id,
      documentNumber: n.credit_note_number,
      documentKind: 'credit_note',
      entryIds: [n.entry_id],
      breakdown: split,
      notSubject: q4(notSubject),
      withheld: { amount: q4(0), entryId: null },
    });
  }
  if (pending.length > 0) {
    out.findings.push({
      codigo: 'IVA-WP-CREDIT-NOTE-PENDING-RESTITUTION',
      severidad: 'aviso',
      mensaje: {
        key: 'filing.workpaper.iva.finding_note_pending_restitution',
        params: {
          through: range.hasta,
          total: pending.reduce((s, p) => s.plus(p.iva), new Decimal(0)).toFixed(2),
          notes: pending.map((p) => `${p.n.credit_note_number} (${p.n.entry_date}, ${p.iva.toFixed(2)})`).join(', '),
        },
      },
    });
  }
  return out;
}
