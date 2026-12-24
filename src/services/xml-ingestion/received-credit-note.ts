import Decimal from 'decimal.js';
import type { ErrorMessageKey } from '../../utils/errors.js';
import type { CfdiFacts } from './cfdi-facts.js';
import { TIPO_RELACION, relationsOf } from './cfdi-facts.js';

// ============================================================
// THE RECEIVED CREDIT NOTE (MNE-001-489, #692)
//
// A vendor's type E with TipoRelacion 01 or 03 lowers the one bill it names:
// DR accounts payable for its total, CR the cost side, and its VAT out of
// "pending crediting" (1135) up to what the bill still has parked there, the
// rest out of creditable VAT (1130). The share already credited comes off the
// credit of the note's month, the unpaid share was never creditable (LIVA
// arts. 5 fr. III and 7; decided in #692 on 2026-11-17).
//
// MNE-001-1219 (#1075): a bill whose VAT was never credited (a non-deductible
// one, a third party's debt, one reclassified as non-deductible) or only in
// part (a split meal) gets that VAT, and the cost, back out of the accounts
// that took them: nothing of it comes off 1130 (LIVA art. 5o. fr. I).
//
// MNE-001-898 (#1074): a note that names several bills of the entity is
// spread over them as the panel key `received_credit_note_spread` says, and
// each share is the note of one bill under the same rule. The CFDI does not
// say how much of the rebate belongs to each related CFDI, so by default
// (`hold`) the note waits and names them: no balance and no VAT moves on a
// spread nobody chose.
//
// MNE-001-898, part 2: a note on a bill already paid, or above what a partly
// paid one still owes, has no payable to lower for that part. It becomes a
// balance in the entity's favour with the vendor (vendor-credit-balance.ts),
// and its VAT leaves 1130, where the payment took it: LIVA art. 7o., third
// paragraph, lowers the creditable VAT of the month the note is received.
//
// This file is the rule as pure functions. Nothing here reads or writes: the
// posting is `postReceivedCreditNote` (received-credit-note-posting.ts).
// ============================================================

/** `journal_entries.source_type` of the note's entry; its `source_id` is the bill. */
export const VENDOR_CREDIT_NOTE_SOURCE = 'vendor_credit_note';

/** The two answers of the panel key `received_credit_note_cost`. */
export type ReceivedCreditNoteCost = 'bill_accounts' | 'purchase_returns';

/**
 * A line of the bill: its account, its amount before tax, and the roles of that account.
 * MNE-001-1056: its own VAT, which an entity whose purchase tax is cost carries in the line's cost.
 */
export interface BillCostLine { accountId: string; amount: string; roles: readonly string[]; tax?: string }

/** The panel key that says how a note over several bills is spread, and its three answers. */
export const SPREAD_KEY = 'received_credit_note_spread';
export type ReceivedCreditNoteSpread = 'hold' | 'pro_rata_by_total' | 'oldest_first';

/** A bill of the entity whose UUID the note names among its related CFDI. */
export interface RelatedBill {
  billNumber: string;
  /** `bills.bill_date`, what `oldest_first` orders by (then the bill number). */
  billDate?: string;
  vendorRfc: string;
  status: string;
  currency: string;
  foreignCurrency: boolean;
  amountDue: string;
  taxAmount: string;
  totalAmount: string;
  /** MNE-001-898, part 2 · What was paid of it (`bills.amount_paid`), and what earlier notes already gave back of that; absent is 0. */
  amountPaid?: string;
  creditedOfPaid?: string;
  /** The payment by check applied to it with no cashing recorded, on books whose VAT waits for that day (LIVA art. 1o.-B). */
  unclearedCheck?: string | null;
  /** A live application from before migration 105 stored no `iva_reclass_amount`. */
  hasApplicationWithoutRelease: boolean;
  lines: readonly BillCostLine[];
}

export type CostCredit =
  | { kind: 'account'; accountId: string; amount: string }
  | { kind: 'role'; role: 'devolucion_compras'; amount: string };

type RefusalReason =
  | 'not_received' | 'not_credit_note' | 'note_foreign_currency' | 'other_taxes' | 'related_bills'
  | 'bill_foreign_currency' | 'other_vendor' | 'bill_not_payable' | 'release_not_recorded'
  | 'exceeds_balance' | 'vat_out_of_proportion' | 'capitalised_line'
  | 'exceeds_paid' | 'cheque_not_cashed'
  | 'spread_on_hold' | 'exceeds_balances' | 'share_exceeds_balance' | 'share_vat_out_of_proportion' | 'undone_share_exceeds_balance';

/**
 * What the note takes off one of its bills: total and VAT, to the cent.
 * `credit` is the part of `total` the bill no longer owes, which stays as a
 * balance in the entity's favour; zero unless the bill was paid.
 */
export interface NoteShare<B extends RelatedBill = RelatedBill> { bill: B; total: string; vat: string; credit: string }

/** Why the note waits, or the bills it lowers and by how much. */
export type NotePlan<B extends RelatedBill = RelatedBill> = { refusal: ErrorMessageKey } | { shares: NoteShare<B>[] };

/** MNE-001-1271 · A share a note over several bills was posted with, in that order, and whether its entry still stands. */
export interface PostedShare<B extends RelatedBill = RelatedBill> { bill: B; total: string; stands: boolean }

/** NOTE: the statuses a payment accepts too (the same list in payments/payment-service.ts). */
export const PAYABLE = ['approved', 'posted', 'partially_paid'];
/** A credit on these would write down an asset, not reverse an expense: a person decides. */
const CAPITALISED_ROLES = ['inventario', 'activo_fijo', 'gasto_anticipado'];
const LEDGER_SCALE = 4;
const CENT = new Decimal('0.01');

/** The transferred VAT of the note, as the taxonomy reads it (`A.ivaTrasladado`). */
export function noteVat(note: CfdiFacts): Decimal {
  return new Decimal(note.ivaTrasladado16).plus(note.ivaTrasladado8);
}

/**
 * Why this note waits for a person, or null when it can be posted. The first
 * reason that holds is the one named; `bills` are the entity's bills among the
 * note's related UUIDs.
 */
export function refusalOf(note: CfdiFacts, bills: readonly RelatedBill[], spread: ReceivedCreditNoteSpread = 'hold'): ErrorMessageKey | null {
  const plan = planOf(note, bills, spread);
  return 'refusal' in plan ? plan.refusal : null;
}

/**
 * The bills the note lowers and by how much, or why it waits. One bill takes
 * the whole note, whatever `spread` says; several are spread by it (`hold`
 * waits). Each share's VAT is the note's in the share's proportion, the last
 * share taking the remainder, and must be its bill's own proportion within a
 * cent, as the whole note is on one bill.
 *
 * MNE-001-1271: with `before`, the shares the note was posted with, some of
 * them undone, it plans the undone ones alone, at what they were: the shares
 * that stand are part of the same note, so no other spread adds up to it.
 */
export function planOf<B extends RelatedBill>(
  note: CfdiFacts, bills: readonly B[], spread: ReceivedCreditNoteSpread = 'hold', before: readonly PostedShare<B>[] = []
): NotePlan<B> {
  const refuse = (reason: RefusalReason, params: Record<string, string | number> = {}): NotePlan<B> => ({ refusal: {
    key: `credit_note.received.refusal.${reason}`,
    params: { note: note.uuid, ...params },
  } });
  const money = (v: Decimal.Value): string => new Decimal(v).toFixed(2);

  if (note.direction !== 'recibido') {
    return refuse('not_received', { issuer: note.emisorRfc, receiver: note.receptorRfc });
  }
  // A CFDI 4.0 can carry several relation nodes (cfdv40.xsd:39): the note is one only when every node says so.
  const relations = [...new Set(relationsOf(note).map((r) => r.tipoRelacion))];
  const creditNote = relations.length > 0 &&
    relations.every((r) => r === TIPO_RELACION.NOTA_CREDITO || r === TIPO_RELACION.DEVOLUCION);
  if (note.tipo !== 'E' || !creditNote) {
    return refuse('not_credit_note', { type: note.tipo, relation: relations.join(', ') || '-' });
  }
  if (note.esMonedaExtranjera) return refuse('note_foreign_currency', { currency: note.moneda });
  const otherTaxes = [note.iepsTrasladado, note.impuestosLocalesTrasladados, note.isrRetenido, note.ivaRetenido, note.impuestosLocalesRetenidos];
  if (otherTaxes.some((amount) => amount !== 0)) return refuse('other_taxes');

  if (bills.length === 0) return refuse('related_bills', { count: 0 });
  const standing = new Set(before.filter((share) => share.stands).map((share) => share.bill));
  const asked = bills.filter((bill) => before.length === 0 || before.some((share) => share.bill === bill && !share.stands));
  for (const bill of asked) {
    const named = { bill: bill.billNumber };
    if (bill.foreignCurrency) return refuse('bill_foreign_currency', { ...named, currency: bill.currency });
    if (bill.vendorRfc !== note.emisorRfc) {
      return refuse('other_vendor', { ...named, issuer: note.emisorRfc, vendor: bill.vendorRfc });
    }
    // NOTE: a paid bill takes a note of its own; in a list, the spread key says how to share what is owed, not what was paid.
    const refundable = bills.length === 1 && bill.status === 'paid' && new Decimal(bill.amountPaid ?? 0).greaterThan(0);
    if (!PAYABLE.includes(bill.status) && !refundable) {
      return refuse('bill_not_payable', { ...named, status: bill.status, payable: PAYABLE.join(', ') });
    }
    if (bill.hasApplicationWithoutRelease) return refuse('release_not_recorded', named);
  }
  const total = new Decimal(note.total);
  const many = bills.length > 1;
  const listed = { bills: bills.map((bill) => bill.billNumber).join(', ') };
  const again = before.length > 0;
  if (many && !again && spread === 'hold') return refuse('spread_on_hold', { ...listed, count: bills.length, key: SPREAD_KEY });
  const owed = bills.reduce((sum, bill) => sum.plus(bill.amountDue), new Decimal(0));
  if (many && !again && total.greaterThan(owed)) return refuse('exceeds_balances', { ...listed, total: money(total), due: money(owed) });

  const vat = noteVat(note);
  const totals = again
    ? before.map((share) => ({ bill: share.bill, total: new Decimal(share.total) }))
    : many ? spreadTotal(total, bills, spread) : [{ bill: bills[0], total }];
  const shares = withVat(totals, total, vat).filter((share) => !standing.has(share.bill));
  for (const share of shares) {
    const named = { bill: share.bill.billNumber };
    const expected = share.total.times(share.bill.taxAmount).dividedBy(share.bill.totalAmount);
    const off = share.vat.minus(expected).abs().toDecimalPlaces(LEDGER_SCALE).greaterThan(CENT);
    // NOTE: MNE-001-582 (#814). This bound is why an unapply or a reversal of a
    // vendor payment needs no cap after a note: the note only lowers what is
    // still owed, its VAT leaves 1135 first (`splitNoteVat`), so 1135 already
    // holds the VAT of the balance owed again. What the note has above that
    // balance never touches the bill: it is a credit of its own, so undoing
    // the payment gives the bill back whole and the credit still stands.
    // One rate of VAT on the whole bill is what lets the note's VAT be read off
    // the bill's own proportion; a bill of mixed rates fails this by more than a cent.
    const credit = many ? new Decimal(0) : Decimal.max(share.total.minus(share.bill.amountDue), 0);
    if (credit.greaterThan(0)) {
      const paid = new Decimal(share.bill.amountPaid ?? 0);
      const credited = new Decimal(share.bill.creditedOfPaid ?? 0);
      const figures = { ...named, total: money(total), due: money(share.bill.amountDue) };
      if (paid.isZero()) return refuse('exceeds_balance', figures);
      if (credit.greaterThan(paid.minus(credited))) {
        return refuse('exceeds_paid', { ...figures, paid: money(paid), credited: money(credited) });
      }
      if (share.bill.unclearedCheck) return refuse('cheque_not_cashed', { ...named, payment: share.bill.unclearedCheck });
    }
    if (!many && off) return refuse('vat_out_of_proportion', { ...named, vat: money(vat), expected: money(expected) });
    const spreadBy = { ...named, spread, share: money(share.total) };
    if (many && share.total.greaterThan(share.bill.amountDue)) {
      return again
        ? refuse('undone_share_exceeds_balance', { ...named, share: money(share.total), due: money(share.bill.amountDue) })
        : refuse('share_exceeds_balance', { ...spreadBy, due: money(share.bill.amountDue) });
    }
    if (off) return refuse('share_vat_out_of_proportion', { ...spreadBy, vat: money(share.vat), expected: money(expected) });
  }
  for (const bill of asked) {
    const capitalised = bill.lines.flatMap((line) => line.roles).find((role) => CAPITALISED_ROLES.includes(role));
    if (capitalised) return refuse('capitalised_line', { bill: bill.billNumber, role: capitalised });
  }
  return { shares: shares.map((share) => ({
    bill: share.bill, total: money(share.total), vat: money(share.vat), credit: money(Decimal.max(share.total.minus(share.bill.amountDue), 0)),
  })) };
}

/**
 * The note's total over several bills. `pro_rata_by_total` by each bill's
 * total, in the order given, the last taking the remainder; `oldest_first`
 * fills each bill's balance from the oldest (bill date, then number). Bills
 * left with nothing get no share.
 */
function spreadTotal<B extends RelatedBill>(total: Decimal, bills: readonly B[], spread: ReceivedCreditNoteSpread): Array<{ bill: B; total: Decimal }> {
  if (spread === 'oldest_first') {
    const key = (bill: B): string => `${bill.billDate ?? ''}\u0000${bill.billNumber}`;
    let left = total;
    return [...bills].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)).map((bill) => {
      const share = Decimal.min(left, bill.amountDue);
      left = left.minus(share);
      return { bill, total: share };
    }).filter((share) => share.total.greaterThan(0));
  }
  const weight = bills.reduce((sum, bill) => sum.plus(bill.totalAmount), new Decimal(0));
  let left = total;
  return bills.map((bill, index) => {
    const share = index === bills.length - 1 ? left : total.times(bill.totalAmount).dividedBy(weight).toDecimalPlaces(2);
    left = left.minus(share);
    return { bill, total: share };
  });
}

/** Each share's VAT: the note's in the share's proportion, to the cent, the last share taking the remainder. */
function withVat<B extends RelatedBill>(shares: Array<{ bill: B; total: Decimal }>, total: Decimal, vat: Decimal): Array<{ bill: B; total: Decimal; vat: Decimal }> {
  let left = vat;
  return shares.map((share, index) => {
    const part = index === shares.length - 1 || total.isZero() ? left : vat.times(share.total).dividedBy(total).toDecimalPlaces(2);
    left = left.minus(part);
    return { ...share, vat: part };
  });
}

/**
 * Splits the note's VAT: out of the pending account up to what the bill still
 * has parked there (`receivedVatStillParked`), the rest out of creditable VAT.
 */
export function splitNoteVat(vat: Decimal.Value, stillParked: Decimal.Value): { fromPending: string; fromCreditable: string } {
  const total = new Decimal(vat);
  const fromPending = Decimal.max(Decimal.min(total, stillParked), 0);
  return {
    fromPending: fromPending.toFixed(LEDGER_SCALE),
    fromCreditable: total.minus(fromPending).toFixed(LEDGER_SCALE),
  };
}

/**
 * The credits of the cost side. `bill_accounts` reverses what the bill booked:
 * one credit per account the bill debited, pro rata to its lines and rounded
 * to the cent, the last one taking the remainder so they sum exactly.
 * `purchase_returns` is one credit on the role of purchase returns.
 */
export function spreadCost(
  cost: Decimal.Value,
  lines: readonly BillCostLine[],
  policy: ReceivedCreditNoteCost
): CostCredit[] {
  const total = new Decimal(cost);
  if (policy === 'purchase_returns') {
    return [{ kind: 'role', role: 'devolucion_compras', amount: total.toFixed(LEDGER_SCALE) }];
  }
  const byAccount = new Map<string, Decimal>();
  for (const line of lines) {
    byAccount.set(line.accountId, (byAccount.get(line.accountId) ?? new Decimal(0)).plus(line.amount));
  }
  const weight = [...byAccount.values()].reduce((sum, amount) => sum.plus(amount), new Decimal(0));
  if (weight.lessThanOrEqualTo(0)) {
    throw new Error('spreadCost: the bill has no line amount to prorate the cost of the note on');
  }
  let left = total;
  const accounts = [...byAccount.entries()];
  return accounts.map(([accountId, amount], index) => {
    const share = index === accounts.length - 1 ? left : total.times(amount).dividedBy(weight).toDecimalPlaces(2);
    left = left.minus(share);
    return { kind: 'account' as const, accountId, amount: share.toFixed(LEDGER_SCALE) };
  });
}
