import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { AppError, textIn, type ErrorMessageKey } from '../../utils/errors.js';
import { decrypt } from '../../utils/encryption.js';
import { getPolicy } from '../policy/policy-service.js';
import { VENDOR_CREDIT_METHOD } from '../ap/vendor-credit-balance.js';
import { TERMINAL_INVOICE_STATUSES } from '../ar/invoice-service.js';
import {
  recordVendorPayment,
  recordCustomerPayment,
  type AplicacionPago,
} from '../payments/payment-service.js';
import { accountsOfKind } from '../payments/own-bank-account.js';
import { cashOnAccountSql } from '../payments/cash-on-account.js';
import type { PagoREP } from './cfdi-facts.js';
import { clabeValida } from '../banking/bank-account-service.js';
import { EXT_MAX_CHARACTERS, FOREIGN_BANK_CODE, officialEnumeration } from '../sat/anexo24/official-enumerations.js';
import { RFC_GENERICO_EXTRANJERO } from '../sat/diot/rfc.js';
import { SAT_CATALOGS } from './sat-catalogs.js';
import { CANCELLED_AT_SAT } from './voided-bill-cfdi.js';

// ============================================================
// EL REP SE LIGA AL PAGO; NO POSTEA EFECTIVO POR SU CUENTA.
//
// Un CFDI tipo P documenta que un dinero se movió y contra qué facturas se
// aplicó. La tentación —y lo que el plan anterior especificaba— es que su
// ingesta postee el asiento directamente: cargo a proveedores, abono a
// bancos, más las líneas del traspaso de IVA. Eso produce dos daños a la vez.
//
// El primero: si el pago también se capturó por la puerta de pagos, el banco
// queda abonado DOS VECES, y el saldo del documento se decrementa por dos
// caminos que no se conocen entre sí.
//
// El segundo es peor porque no se ve. Si además se liberan las líneas de IVA,
// el impuesto se traspasa dos veces; pero `ivaStillParked` topa el exceso
// contra lo que queda aparcado y NO avisa, así que la póliza cuadra y la
// declaración mensual sale mal. Un número equivocado que cuadra no lo
// encuentra nadie.
//
// Por eso aquí el REP nunca escribe un asiento. Resuelve a qué pago
// corresponde y, si ese pago no existe, lo crea POR LA PUERTA DE PAGOS. Esa
// puerta ya libera el IVA —`ivaReclassLines` no lee el pago, lee las filas de
// aplicación—, así que el traspaso sale gratis, en la misma póliza y sin una
// sola línea de impuesto escrita aquí. La ligadura primero; el impuesto es su
// consecuencia, nunca al revés.
// ============================================================

export type AccionREP = 'ya_ligado' | 'casado' | 'creado' | 'revision';

export interface ResultadoREP {
  accion: AccionREP;
  paymentId?: string;
  /** Por qué se hizo lo que se hizo. Se guarda con el documento. */
  motivo: string;
  /**
   * The node's warnings. The caller saves those of a posted node on the
   * pre-registration: it answers `ya_ligado` on the next run and would never
   * say them again.
   */
  avisos: string[];
}

/** An invoice the lookup found by UUID, as a review reason names it. */
interface NamedInvoice {
  number: string;
  status: string;
}

const namesOf = (invoices: NamedInvoice[]): string =>
  invoices.map((i) => `${i.number} (${i.status})`).join(', ');

// NOTE: prose in place, as every other reason of this module: a service may not
// reach the language catalog (plan criterion report-labels-come-from-the-catalog).
const WAYS_OUT =
  'Si la venta sigue en pie, el error fue la anulación: mientras su CFDI siga esperando aprobación, ' +
  'aprueba su borrador para registrar otra vez la factura y después corre `mnemosine rep reconcile`; ' +
  'si ese CFDI ya no espera, una persona decide cómo registrarla. Si el error es el complemento, ' +
  'sustitúyelo o cancélalo en el PAC o en el portal del SAT: este sistema no cancela CFDI.';

interface DocumentoResuelto {
  uuid: string;
  documentId: string;
  counterpartyId: string;
  currencyCode: string;
  /** IVA y total del documento original, para validar el IVA que el REP declara. */
  taxAmount: string;
  totalAmount: string;
  impPagado: number;
  ivaTrasladadoDR?: number;
}

/**
 * The date the payment node states, or null when it states none that can be
 * read. The date of the CFDI never stands in for it (MNE-001-1329, #1529): RMF
 * 2026 rule 2.7.1.32 lets the receipt be issued up to the fifth day of the
 * month after the payment, and LIVA art. 5 fr. III credits the VAT in the month
 * of the payment. A day off the calendar (30 February) is not read as the next.
 */
export function paymentDateOf(pago: PagoREP): Date | null {
  const stated = (pago.fechaPago ?? '').trim();
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(stated) ?? [];
  if (day === undefined) return null;
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.getUTCMonth() !== Number(month) - 1 || calendar.getUTCDate() !== Number(day)) return null;
  const date = new Date(stated);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * c_FormaPago → the `payment_method` vocabulary of the tables, and the
 * allow-list of MNE-001-948 (#1079): only these forms move money, so only
 * these create a payment. 02, 03, 04 and 28 move the bank; 01 moves the cash
 * box; a received 04 moves the entity's credit card (#1512). Any other form
 * (17 compensación, 12 dación, 15 condonación…) settles a document without
 * money, and a node that states one, or none, waits for a person
 * (`ownAccountOf`).
 *
 * Both sides keep form 28 as debit_card: vendor_payments admits it since
 * migration 400 (MNE-001-959), so a debit card is no longer stored as other.
 */
const FORMA_PAGO: Partial<Record<string, { ap: string; ar: string }>> = {
  '01': { ap: 'cash', ar: 'cash' },
  '02': { ap: 'check', ar: 'check' },
  '03': { ap: 'spei', ar: 'spei' },
  '04': { ap: 'credit_card', ar: 'credit_card' },
  '28': { ap: 'debit_card', ar: 'debit_card' },
};
const CASH_FORM = '01';
const CARD_FORM = '04';
/** The two forms, check and transfer, whose payment node states the payer's bank. */
const FORMS_WITH_AN_ORIGIN_BANK = ['02', '03'];
/** What the receipt's column for the payer's account holds (migration 335). */
const ACCOUNT_MAX = 50;

/** A review reason written by key, in the language the others are stored in. */
const reason = (key: ErrorMessageKey['key'], params: NonNullable<ErrorMessageKey['params']>): string =>
  textIn({ key, params }, 'es');

/** An account identifier as it compares: its letters and digits, upper case. */
export const bare = (v: string | null | undefined): string => (v ?? '').replace(/[^0-9a-z]/gi, '').toUpperCase();

export interface OwnAccountIdentifiers {
  clabe_encrypted: string | null;
  account_number_encrypted: string | null;
  iban: string | null;
}

/**
 * Whether a payer's number tells an account of a bank. In c_FormaPago the
 * pattern of the payer's account is 16 digits alone for a debit card (28), and
 * 10, 16 or 18 for a transfer (03): the number of a card or of a mobile phone
 * belongs to an account it does not state, so no register of accounts can say
 * whose it is.
 */
export const statesAnAccount = (form: string, number: string): boolean =>
  !((['03', '28'].includes(form) && /^\d{16}$/.test(number)) || (form === '03' && /^\d{10}$/.test(number)));

interface OwnAccountRow extends OwnAccountIdentifiers {
  id: string;
  account_name: string;
  account_type: string;
  currency_code: string;
  gl_account_id: string;
  ledger_code: string | null;
}

/** What identifies an own account, bare. Decrypted to compare and never returned. */
export function identifiersOf(account: OwnAccountIdentifiers): string[] {
  const found = [bare(account.iban)];
  for (const sealed of [account.clabe_encrypted, account.account_number_encrypted]) {
    if (!sealed) continue;
    try {
      found.push(bare(decrypt(sealed)));
    } catch {
      // A number that no longer decrypts identifies nothing: the node waits.
    }
  }
  return found.filter((x) => x !== '');
}

/**
 * MNE-001-948 (#1079) · The own account the payment a node creates moves, or
 * the reason the node waits. LIVA arts. 1-B and 5 fr. III: the VAT follows the
 * effective payment, and the payment's entry is what releases it, so a node
 * creates one only when its form moved money and the account is known.
 *
 *   · a form off the allow-list, or none: waits;
 *   · 01: the entity's one active petty-cash account, or waits;
 *   · 04 received (#1512): the entity's one active credit-card account, or
 *     the one whose whole number CtaOrdenante states, or waits. LISR art. 27
 *     fr. III lists the credit card as a means of payment of its own, and
 *     LIVA art. 1o.-B, fourth paragraph, dates a card payment on the day the
 *     card is accepted: what it moves is the card's liability, not the bank;
 *   · 02, 03, 04 issued, 28: with no active account where bank money sits,
 *     `null`, so the bank role as before; with one, that one when naming it
 *     moves nothing (`onlyAccount`), or waits when CtaOrdenante states
 *     another (MNE-001-1329); with several, the one the receipt
 *     names (CtaOrdenante when received, CtaBeneficiario when issued) by its
 *     whole CLABE, number or IBAN, or waits. Never the last four digits: a
 *     guess would move the wrong account.
 *
 * A credit card is a liability, not an account bank money leaves, so it does
 * not count among the bank accounts. An issued 04 is the customer's card: the
 * money reaches the bank. One read of the entity's active accounts, by its index.
 */
async function ownAccountOf(
  entityId: string,
  lado: 'ap' | 'ar',
  pago: PagoREP,
  currency: string
): Promise<{ method: string; bankAccountId: string | null; warning?: string } | { review: string }> {
  const form = pago.formaDePagoP ?? '';
  const method = FORMA_PAGO[form]?.[lado];
  if (!method) {
    const name = (SAT_CATALOGS.FORMA_PAGO as Record<string, string | undefined>)[form];
    return {
      review: reason('error.CFDI_REQUIERE_DECISION.rep_form_moves_no_bank', {
        stated: form === '' ? 'no' : 'yes',
        form: name ? `${form} (${name})` : form,
      }),
    };
  }
  const command = lado === 'ap' ? 'payment create --bank' : 'receipt record --bank';
  const active = await query<OwnAccountRow>(
    `SELECT b.id, b.account_name, b.account_type, TRIM(b.currency_code) AS currency_code, b.gl_account_id,
            a.code AS ledger_code, b.clabe_encrypted, b.account_number_encrypted, b.iban
       FROM bank_accounts b LEFT JOIN accounts a ON a.id = b.gl_account_id AND a.entity_id = b.entity_id
      WHERE b.entity_id = $1 AND b.is_active`,
    [entityId]
  );
  if (form === CASH_FORM) {
    const boxes = accountsOfKind(active.rows, 'cash');
    return boxes.length === 1
      ? { method, bankAccountId: boxes[0].id }
      : { review: reason('error.CFDI_REQUIERE_DECISION.rep_cash_box', { count: boxes.length, command }) };
  }
  if (form === CARD_FORM && lado === 'ap') {
    const cards = accountsOfKind(active.rows, 'card');
    const named = bare(pago.payerAccount);
    const card = cards.length === 1 ? cards : cards.filter((a) => named !== '' && identifiersOf(a).includes(named));
    if (card.length === 1) return { method, bankAccountId: card[0].id };
    return {
      review: reason('error.CFDI_REQUIERE_DECISION.rep_credit_card', {
        count: cards.length,
        named: named === '' ? 'no' : 'yes',
        last4: named.slice(-4),
        command,
      }),
    };
  }
  const banks = accountsOfKind(active.rows, 'bank');
  if (banks.length === 0) return { method, bankAccountId: null };
  const named = bare(lado === 'ap' ? pago.payerAccount : pago.payeeAccount);
  if (lado === 'ap' && banks.length === 1 && named !== '' && statesAnAccount(form, named) && !identifiersOf(banks[0]).includes(named)) {
    // MNE-001-1329 (#1529): LISR art. 27 fr. III, «desde cuentas abiertas a nombre del contribuyente».
    return {
      review: reason('error.CFDI_REQUIERE_DECISION.rep_account_not_ours', {
        account: banks[0].account_name, last4: named.slice(-4),
      }),
    };
  }
  if (banks.length === 1) return { method, ...(await onlyAccount(entityId, lado, banks[0], named, currency)) };
  const matches = named === '' ? [] : banks.filter((a) => identifiersOf(a).includes(named));
  if (matches.length === 1) return { method, bankAccountId: matches[0].id };
  return {
    review: reason('error.CFDI_REQUIERE_DECISION.rep_own_account', {
      count: banks.length,
      field: lado === 'ap' ? 'CtaOrdenante' : 'CtaBeneficiario',
      named: named === '' ? 'no' : 'yes',
      last4: named.slice(-4),
      command,
    }),
  };
}

/**
 * MNE-001-1246 (#1394) · The entity's one bank account, named on the payment
 * so its Anexo 24 voucher can declare our bank, but only when naming it moves
 * nothing. The payment posts to the ledger account of the bank role when it
 * names no account and to the bank account's own when it does, so it is named
 * when both are the same ledger account. Otherwise the payment is created as
 * before, naming none, and a warning saved with the receipt says why:
 *
 *   · an issued REP states an account that is not this one: the voucher
 *     would declare what the REP contradicts (a received one waits before
 *     this is asked);
 *   · a received REP states the number of a card or of a mobile phone, which
 *     tells no account (`statesAnAccount`);
 *   · the bank account posts to another ledger account: which of the two is
 *     right is not in the REP;
 *   · it is kept in another currency than the document (CFF art. 20: what the
 *     bank converted is a datum the REP does not carry).
 */
async function onlyAccount(
  entityId: string,
  side: 'ap' | 'ar',
  account: OwnAccountRow,
  named: string,
  currency: string
): Promise<{ bankAccountId: string | null; warning?: string }> {
  const unnamed = (why: 'stated' | 'no_account' | 'ledger' | 'currency', role = '') => ({
    bankAccountId: null,
    warning: reason('rep.own_account_not_named', {
      why,
      account: account.account_name,
      field: side === 'ap' ? 'CtaOrdenante' : 'CtaBeneficiario',
      last4: named.slice(-4),
      ledger: account.ledger_code ?? account.gl_account_id,
      role,
      kept: account.currency_code,
      currency,
    }),
  });
  if (named !== '' && !identifiersOf(account).includes(named)) return unnamed(side === 'ap' ? 'no_account' : 'stated');
  const role = (await query<{ account_id: string; code: string }>(
    `SELECT r.account_id, a.code FROM account_roles r JOIN accounts a ON a.id = r.account_id AND a.entity_id = r.entity_id
      WHERE r.entity_id = $1 AND r.role = 'banco' AND r.qualifier IS NULL`,
    [entityId]
  )).rows[0];
  if (role?.account_id !== account.gl_account_id) return unnamed('ledger', role?.code ?? 'banco');
  if (account.currency_code !== currency) return unnamed('currency');
  return { bankAccountId: account.id };
}

/** The payer's side of a receipt's trace, as `recordCustomerPayment` takes it. */
export interface PayerTrace {
  payerBankCode?: string;
  payerForeignBank?: string;
  payerAccount?: string;
}

/**
 * MNE-001-635 (#1394) · What the payment node of an issued REP says of the
 * customer's bank, for the receipt it creates: the origin of the voucher's
 * payment node, which `receipt record` captures by hand (#611).
 *
 * SAT, filling guide of the payment receipt, version 2.0: RfcEmisorCtaOrd is the tax id of
 * the bank the payer's account is at, XEXX010101000 for a foreign one, whose
 * name NomBancoOrdExt then has to carry; CtaOrdenante is that account.
 *
 *   · a foreign bank: its name, and the account when the node states one;
 *   · a CLABE in CtaOrdenante: its first three digits are the bank's code,
 *     the reading `bank account create` makes, kept only when the check digit
 *     holds and the SAT's bank catalogue has the code;
 *   · anything else, a bank named only by its RFC included: nothing. No
 *     published table takes that RFC to a bank code, and a code is never guessed,
 *     so the voucher is named with `receipt trace record`, as before.
 *
 * It returns only what `assertPayerTrace` accepts: a datum the receipt cannot
 * keep must not send to review a REP whose money is known.
 */
export function payerTraceOf(node: PagoREP): PayerTrace {
  if (!FORMS_WITH_AN_ORIGIN_BANK.includes(node.formaDePagoP ?? '')) return {};
  const account = (node.payerAccount ?? '').trim();
  if ((node.payerBankRfc ?? '').trim().toUpperCase() === RFC_GENERICO_EXTRANJERO) {
    const name = (node.payerBankName ?? '').replace(/\s+/g, ' ').trim();
    if (name === '' || name.length > EXT_MAX_CHARACTERS || account.length > ACCOUNT_MAX) return {};
    return { payerForeignBank: name, ...(account === '' ? {} : { payerAccount: account }) };
  }
  const clabe = bare(account);
  const bank = clabe.slice(0, 3);
  if (!clabeValida(clabe) || bank === FOREIGN_BANK_CODE || !officialEnumeration('c_Banco').has(bank)) return {};
  return { payerBankCode: bank, payerAccount: clabe };
}

/**
 * Liga un nodo `Pago` de un REP contra el pago que documenta.
 *
 * `indice` es la posición del nodo dentro del complemento: un REP puede
 * documentar varios movimientos de banco, y cada uno es una fila de pago.
 */
export async function ligarPagoREP(opts: {
  tenantId: string;
  entityId: string;
  userId: string;
  cfdiUuid: string;
  direction: 'emitido' | 'recibido';
  indice: number;
  pago: PagoREP;
  monedaFuncional: string;
}): Promise<ResultadoREP> {
  const avisos: string[] = [];
  const lado = opts.direction === 'recibido' ? 'ap' : 'ar';
  const tabla = lado === 'ap' ? 'vendor_payments' : 'customer_payments';

  // ── Idempotencia, antes que nada ──
  // La llave (entidad, uuid, índice) la impone además un índice único parcial
  // en la base: esta consulta evita el error, no lo sustituye. Both compare the
  // UUID in any letter case (migration 420).
  const ya = await query<{ id: string }>(
    `SELECT id FROM ${tabla}
      WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2) AND cfdi_pago_indice = $3`,
    [opts.entityId, opts.cfdiUuid, opts.indice]
  );
  if (ya.rows.length > 0) {
    return {
      accion: 'ya_ligado',
      paymentId: ya.rows[0].id,
      motivo: 'Este nodo de pago del comprobante ya está ligado a un pago registrado.',
      avisos,
    };
  }

  const ctx = { tenantId: opts.tenantId, entityId: opts.entityId };

  // ── Moneda ──
  const monedaP = opts.pago.monedaP ?? opts.monedaFuncional;
  const hayMonedaExtranjera =
    monedaP !== opts.monedaFuncional ||
    opts.pago.docsRelacionados.some(
      (d) => d.monedaDR && d.monedaDR !== opts.monedaFuncional
    );
  if (hayMonedaExtranjera) {
    const pol = await getPolicy(ctx, 'rep_moneda_extranjera');
    if (pol.value !== 'payment_day_rate') {
      // Any value other than the explicit one is treated as do-not-match:
      // the vocabulary is closed when declared and open when written, so an
      // unknown value (including the retired `tc_documento`) cannot move money.
      return {
        accion: 'revision',
        motivo:
          `El pago viene en ${monedaP} y la moneda funcional es ${opts.monedaFuncional}. ` +
          'La política rep_moneda_extranjera pide no registrar solos los comprobantes en otra ' +
          'moneda (su diferencia cambiaria la realizaría el motor de pagos), así que queda para revisión.',
        avisos,
      };
    }
    avisos.push(
      `Pago en ${monedaP}: se registra por el motor de pagos, que realiza la diferencia cambiaria ` +
        'al tipo de cambio del día del pago (fuente_tipo_cambio), no al TipoCambioP del comprobante.'
    );
  }

  // ── Los documentos que el REP relaciona ──
  const resueltos: DocumentoResuelto[] = [];
  const desconocidos: string[] = [];
  const annulled: NamedInvoice[] = [];
  for (const dr of opts.pago.docsRelacionados) {
    const found = await resolverDocumento(opts.entityId, dr.uuid, lado);
    if (found.live.length > 1) {
      // No policy is read: taking one of two live invoices is never a legitimate choice.
      return {
        accion: 'revision',
        motivo: lado === 'ap' ? reason('error.CFDI_REQUIERE_DECISION.rep_live_bills', { bills: namesOf(found.live), uuid: dr.uuid }) :
          `Las facturas ${namesOf(found.live)} están todas vivas y llevan el UUID ${dr.uuid} que este ` +
          'complemento paga. Tomar una en silencio podría liquidar la equivocada, así que no se registró ' +
          'ni se ligó nada: cuando sólo una de ellas quede viva, corre `mnemosine rep reconcile`.',
        avisos,
      };
    }
    if (found.live.length === 1) {
      resueltos.push({ ...found.live[0].doc, uuid: dr.uuid, impPagado: dr.impPagado, ivaTrasladadoDR: dr.ivaTrasladadoDR });
    } else if (found.annulled.length > 0) {
      annulled.push(...found.annulled);
    } else {
      desconocidos.push(dr.uuid);
    }
  }

  // ── A document only annulled invoices carry (MNE-001-524, #672) ──
  //
  // A void or cancelled invoice holds no receivable, so the REP and the books
  // contradict each other for it; so do they for a bill (MNE-001-1329). This runs before the unknown-document check
  // and before the search for a captured payment: the reason names the invoice
  // under every policy, and a collection still applied to it is never linked.
  if (annulled.length > 0) {
    const invoices = namesOf(annulled);
    if (resueltos.length === 0) {
      // No option of any key posts this node, so none is read.
      return {
        accion: 'revision',
        motivo: lado === 'ap' ? reason('error.CFDI_REQUIERE_DECISION.rep_annulled_bill', { bills: invoices, live: 'no' }) :
          `Este pago del complemento no paga ninguna factura viva: el UUID que nombra está en ${invoices}, ` +
          `que los libros anularon. No se registró ni se ligó nada. ${WAYS_OUT}`,
        avisos,
      };
    }
    // Any value other than the explicit one holds the node, as rep_moneda_extranjera does above.
    if ((await getPolicy(ctx, 'rep_voided_document')).value !== 'post_live_documents') {
      return {
        accion: 'revision',
        motivo: lado === 'ap' ? reason('error.CFDI_REQUIERE_DECISION.rep_annulled_bill', { bills: invoices, live: 'yes' }) :
          `Este pago del complemento paga además ${invoices}, que los libros anularon, así que todo el ` +
          'pago espera y no se registró ni se ligó nada (política rep_voided_document; con ' +
          `post_live_documents sólo se cobran sus facturas vivas). ${WAYS_OUT}`,
        avisos,
      };
    }
    avisos.push(
      lado === 'ap' ? reason('rep.annulled_bill_left_out', { bills: invoices }) :
      `El complemento paga además ${invoices}, que los libros anularon. No se aplicó nada a lo anulado y su parte ` +
        'del movimiento de banco no está registrada: sólo se cobraron las facturas vivas (política ' +
        'rep_voided_document = post_live_documents).'
    );
  }

  if (desconocidos.length > 0) {
    const pol = await getPolicy(ctx, 'rep_documento_desconocido');
    // CONTRACT: every value but postear_sin_iva parks the node, so `preguntar` (kept for stored answers, #667) reads as `esperar`.
    if (pol.value !== 'postear_sin_iva') {
      return {
        accion: 'revision',
        motivo:
          `El comprobante relaciona ${desconocidos.length} documento(s) que el sistema no tiene ` +
          `(${desconocidos[0]}${desconocidos.length > 1 ? ', …' : ''}). Sin la factura original no ` +
          'hay base contra la cual repartir el IVA de esa parcialidad, así que el impuesto se ' +
          'queda aparcado —que es donde la ley lo quiere hasta que haya documento que lo ampare—. ' +
          'Cuando esa factura se ingiera, reprocesa este comprobante: nada lo reintenta solo.',
        avisos,
      };
    }
    avisos.push(
      `Se ignoran ${desconocidos.length} documento(s) que el sistema no tiene (${desconocidos.join(', ')}): ` +
        'su IVA no se traspasa.'
    );
  }

  if (resueltos.length === 0) {
    return {
      accion: 'revision',
      motivo: 'Ningún documento del comprobante corresponde a una factura o gasto del sistema.',
      avisos,
    };
  }

  const contrapartes = new Set(resueltos.map((r) => r.counterpartyId));
  if (contrapartes.size > 1) {
    return {
      accion: 'revision',
      motivo:
        'El nodo de pago aplica a documentos de más de una contraparte. Un movimiento de banco ' +
        'tiene un solo tercero; repartirlo entre varios exige decidir a mano cuánto es de cada uno.',
      avisos,
    };
  }

  const fecha = paymentDateOf(opts.pago);
  if (!fecha) {
    const stated = (opts.pago.fechaPago ?? '').trim();
    return {
      accion: 'revision',
      motivo: reason('error.CFDI_REQUIERE_DECISION.rep_payment_date', {
        stated: stated === '' ? 'no' : 'yes', date: stated.slice(0, 40),
      }),
      avisos,
    };
  }
  const tolerancia = new Decimal(
    (await getPolicy(ctx, 'rep_tolerancia_importe')).value || '0.01'
  );
  const ventana = Number((await getPolicy(ctx, 'rep_ventana_dias')).value || '3');

  // ── El IVA que el REP declara se COTEJA contra el del documento ──
  //
  // `ImpuestosDR` es la cifra del SAT para esta parcialidad. La liberación
  // del impuesto sale del prorrateo sobre el documento (ivaToReclassify), así
  // que si las dos cifras divergen más que la tolerancia, casar o crear
  // liberaría un importe distinto del que el comprobante ampara — y eso es
  // exactamente lo que LIVA art. 5 fracc. III no permite. Se detiene aquí,
  // con las dos cifras nombradas, en vez de elegir una en silencio.
  for (const r of resueltos) {
    if (r.ivaTrasladadoDR === undefined) continue;
    const total = new Decimal(r.totalAmount);
    if (total.isZero()) continue;
    const prorrateado = new Decimal(r.taxAmount)
      .times(new Decimal(r.impPagado).dividedBy(total))
      .toDecimalPlaces(2);
    const declarado = new Decimal(r.ivaTrasladadoDR);
    if (prorrateado.minus(declarado).abs().greaterThan(tolerancia)) {
      return {
        accion: 'revision',
        motivo:
          `El comprobante declara ${declarado.toFixed(2)} de IVA para el documento ${r.uuid} ` +
          `y el prorrateo sobre la factura da ${prorrateado.toFixed(2)}. Liberar cualquiera de ` +
          'las dos cifras contradiría a la otra: puede ser otra parcialidad, un documento ' +
          'corregido, o un error del emisor. Se revisa a mano.',
        avisos,
      };
    }
  }

  // El importe con el que se busca es EL MISMO con el que se crearía: la suma
  // de lo aplicado a documentos resueltos. La primera versión buscaba por el
  // `Monto` del nodo y creaba por la suma resuelta; cuando divergían —un DR
  // ignorado por política, una comisión del emisor— el pago capturado a mano
  // no se encontraba y se creaba el duplicado que este módulo existe para
  // impedir. Verificado con reproducción: banco abonado dos veces e IVA
  // liberado dos veces, con la póliza cuadrando.
  const importe = resueltos.reduce((s, r) => s.plus(r.impPagado), new Decimal(0));
  if (opts.pago.monto && !new Decimal(opts.pago.monto).minus(importe).abs().lessThanOrEqualTo(tolerancia)) {
    avisos.push(
      `El Monto del nodo de pago (${new Decimal(opts.pago.monto).toFixed(2)}) no coincide con la ` +
        `suma de sus parcialidades resueltas (${importe.toFixed(2)}); se opera por la suma resuelta.`
    );
  }

  const candidato = await buscarPagoExistente({
    tabla,
    lado,
    entityId: opts.entityId,
    counterpartyId: [...contrapartes][0],
    importe,
    tolerancia,
    fecha,
    ventana,
    documentIds: resueltos.map((r) => r.documentId),
  });

  if (candidato) {
    // Casar es ANOTAR, no volver a postear: el asiento del pago ya existe y ya
    // liberó su IVA cuando se registró. Escribir aquí una segunda póliza es
    // exactamente el doble abono que este módulo evita.
    //
    // Invariant 3: entity scope and the same state predicate the search used
    // (no REP linked yet), then rowCount. Between the search and this UPDATE
    // another REP can claim the payment; overwriting its link would leave that
    // REP pointing at nothing, so zero rows goes to review instead.
    const linked = await query(
      `UPDATE ${tabla} SET cfdi_uuid = $2, cfdi_pago_indice = $3
        WHERE id = $1 AND entity_id = $4 AND cfdi_uuid IS NULL`,
      [candidato.id, opts.cfdiUuid, opts.indice, opts.entityId]
    );
    if (linked.rowCount !== 1) {
      return {
        accion: 'revision',
        motivo:
          `El pago ${candidato.numero} quedó ligado a otro comprobante mientras se procesaba éste. ` +
          'No se sobrescribe esa ligadura: reprocesa este comprobante para buscar otra vez.',
        avisos,
      };
    }
    return {
      accion: 'casado',
      paymentId: candidato.id,
      motivo:
        `El comprobante corresponde al pago ${candidato.numero}, ya registrado. Se anota la ` +
        'ligadura y no se postea nada: el asiento de ese pago ya movió el banco y ya liberó su IVA.',
      avisos,
    };
  }

  // ── Its money may already be on file, on account (MNE-001-1330, #1529) ──
  //
  // Asked only of a form that moves money: with any other the node waits below
  // for that reason, and one that pays nothing matches no money. Naming comes
  // before the policy, because under either answer a person has to know the
  // payment exists. It is never linked from here: two payments of one amount
  // in one week can be two.
  if (FORMA_PAGO[opts.pago.formaDePagoP ?? ''] && importe.greaterThan(0)) {
    const currency = resueltos[0].currencyCode;
    const unapplied = await paymentsOnAccount({
      side: lado, entityId: opts.entityId, counterpartyId: [...contrapartes][0], currency,
      amount: importe, tolerance: tolerancia, date: fecha, window: ventana,
    });
    if (unapplied.length > 0) {
      return {
        accion: 'revision',
        motivo: reason('error.CFDI_REQUIERE_DECISION.rep_money_on_account', {
          side: lado,
          count: unapplied.length,
          payments: unapplied.map((p) => reason('rep.payment_on_account', { ...p, currency })).join(', '),
          amount: importe.toFixed(2),
          currency,
          date: (opts.pago.fechaPago ?? '').trim().slice(0, 10),
        }),
        avisos,
      };
    }
  }

  // ── No hay pago: decide la política ──
  const pol = await getPolicy(ctx, 'rep_pago_no_registrado');
  if (pol.value !== 'crear_pago') {
    return {
      accion: 'revision',
      motivo:
        'No hay ningún pago registrado que corresponda a este comprobante, y la política dice que ' +
        'la ingesta no cree pagos por su cuenta. Queda para que una persona lo confirme.',
      avisos,
    };
  }

  // MNE-001-948: the form and the own account decide before anything is written.
  const own = await ownAccountOf(opts.entityId, lado, opts.pago, resueltos[0].currencyCode);
  if ('review' in own) return { accion: 'revision', motivo: own.review, avisos };
  if (own.warning) avisos.push(own.warning);

  const aplicaciones: AplicacionPago[] = resueltos.map((r) => ({
    documentId: r.documentId,
    amountApplied: new Decimal(r.impPagado).toFixed(2),
  }));

  // La suma de las aplicaciones manda sobre el `Monto` del nodo: la puerta de
  // pagos exige que cuadren exactamente, y lo que se aplica a documentos es lo
  // que el propio comprobante reparte.
  const total = aplicaciones
    .reduce((s, a) => s.plus(a.amountApplied), new Decimal(0))
    .toFixed(2);
  if (!importe.minus(total).abs().lessThanOrEqualTo(tolerancia)) {
    avisos.push(
      `El importe del nodo de pago (${importe.toFixed(2)}) no coincide con la suma de sus ` +
        `parcialidades (${total}); se registra por la suma de las parcialidades.`
    );
  }

  const entrada = {
    entityId: opts.entityId,
    counterpartyId: [...contrapartes][0],
    paymentAmount: total,
    paymentDate: fecha,
    paymentMethod: own.method,
    bankAccountId: own.bankAccountId,
    // MNE-001-1332: which account is already decided here; naming none is on purpose, and `own.warning` says why.
    bankLeftUnnamed: own.bankAccountId === null,
    referenceNumber: opts.pago.numOperacion ?? null,
    memo: `REP ${opts.cfdiUuid}`,
    applications: aplicaciones,
    currencyCode: resueltos[0].currencyCode,
    cfdiUuid: opts.cfdiUuid,
    cfdiPagoIndice: opts.indice,
  };

  // La puerta de pagos valida de verdad —que el documento admita pago, que la
  // suma cuadre, que la moneda coincida— y ésa es la razón de pasar por ella.
  // Su rechazo no es un fallo del sistema sino un hallazgo sobre este
  // comprobante: se convierte en revisión con el motivo, porque una ingesta es
  // un LOTE y un REP que no se puede registrar no debe tumbar los demás.
  let r: { paymentId: string };
  try {
    r =
      lado === 'ap'
        ? await recordVendorPayment(entrada, opts.userId)
        : await recordCustomerPayment({ ...entrada, ...payerTraceOf(opts.pago) }, opts.userId);
  } catch (e) {
    return {
      accion: 'revision',
      motivo:
        // The reason is stored with the document in Spanish, so a refusal
        // written by key renders in Spanish too: one language in every
        // session (MNE-001-728). Its `message` is English.
        'El comprobante no se pudo registrar como pago: ' +
        (e instanceof AppError ? e.localized('es') : (e as Error).message),
      avisos,
    };
  }

  return {
    accion: 'creado',
    paymentId: r.paymentId,
    motivo:
      'No había pago registrado, así que se creó desde el comprobante y se aplicó a cada documento ' +
      'que relaciona. Al escribirlo por la puerta de pagos, el IVA aparcado se libera en la misma ' +
      'póliza, sin una línea de impuesto escrita a mano.',
    avisos,
  };
}

type SystemDocument = Omit<DocumentoResuelto, 'uuid' | 'impPagado'>;

/** Every document of the entity that carries a UUID, split by whether it still holds a balance. */
interface DocumentLookup {
  live: Array<NamedInvoice & { doc: SystemDocument }>;
  /** Void or cancelled invoices, and bills whose CFDI the SAT cancelled: known to the books, and no payment settles them. */
  annulled: NamedInvoice[];
}

/**
 * Del UUID fiscal al documento del sistema.
 *
 * Issued invoices carry their UUID in their own table, and more than one can
 * carry the same one: the column has a plain index, and a void invoice keeps
 * its UUID next to the live one booked after it (MNE-001-524, #672). So every
 * invoice with the UUID is read, and the caller tells none, one and many
 * apart. The UUID compares without case, as the approval's own check and the
 * census do: the parser stores it as written and the REP writes it as its
 * issuer did.
 *
 * A bill is looked up the same way (MNE-001-1329, #1529) and by both of its
 * roads: the pre-registration that created it, which keeps the XML, and its
 * own `bills.cfdi_uuid` (migration 037, ING-1, #318). It is annulled when it is
 * void or cancelled, or when the SAT reports its CFDI cancelled: LIVA art. 5
 * fr. II credits the VAT a CFDI states, and that one no longer stands. Same
 * entity scope in every query.
 */
async function resolverDocumento(
  entityId: string,
  uuid: string,
  lado: 'ap' | 'ar'
): Promise<DocumentLookup> {
  if (lado === 'ar') {
    // La primera versión consultaba `balance_due`, columna que no existe —la
    // tabla se creó con `amount_due`— así que TODO REP emitido moría con un
    // 42703 de Postgres y el pre-registro caía en 'error'. Nadie lo vio
    // porque la suite sólo cubría el lado de proveedores: una rama sin
    // prueba no está «casi lista», está sin ejecutar.
    const r = await query<{
      id: string; invoice_number: string; status: string; customer_id: string; currency_code: string;
      tax_amount: string; total_amount: string;
    }>(
      `SELECT id, invoice_number, status, customer_id, currency_code,
              tax_amount::text AS tax_amount, total_amount::text AS total_amount
         FROM invoices WHERE entity_id = $1 AND lower(cfdi_uuid) = lower($2)
        ORDER BY created_at`,
      [entityId, uuid]
    );
    const lookup: DocumentLookup = { live: [], annulled: [] };
    for (const row of r.rows) {
      const named = { number: row.invoice_number, status: row.status };
      if ((TERMINAL_INVOICE_STATUSES as readonly string[]).includes(row.status)) {
        lookup.annulled.push(named);
        continue;
      }
      lookup.live.push({
        ...named,
        doc: {
          documentId: row.id, counterpartyId: row.customer_id, currencyCode: row.currency_code,
          taxAmount: row.tax_amount, totalAmount: row.total_amount,
        },
      });
    }
    return lookup;
  }
  const bills = await query<{
    id: string; bill_number: string; status: string; vendor_id: string; currency_code: string;
    tax_amount: string; total_amount: string; cfdi_cancelled: boolean;
  }>(
    `SELECT b.id, b.bill_number, b.status, b.vendor_id, b.currency_code,
            b.tax_amount::text AS tax_amount, b.total_amount::text AS total_amount,
            ${CANCELLED_AT_SAT} AS cfdi_cancelled
       FROM bills b
       CROSS JOIN (SELECT $1::uuid AS entity_id, $2::text AS cfdi_uuid,
                          (SELECT d.sat_validation_status FROM xml_documents d
                            WHERE d.entity_id = $1 AND lower(d.cfdi_uuid) = lower($2)) AS sat_validation_status) x
      WHERE b.entity_id = $1
        AND b.id IN (SELECT own.id FROM bills own WHERE own.entity_id = $1 AND lower(own.cfdi_uuid) = lower($2)
                     UNION
                     SELECT p.bill_id FROM pre_registrations p JOIN xml_documents d ON d.id = p.xml_document_id
                      WHERE p.entity_id = $1 AND d.entity_id = $1 AND lower(d.cfdi_uuid) = lower($2))
      ORDER BY b.created_at, b.bill_number COLLATE "C"`,
    [entityId, uuid]
  );
  const lookup: DocumentLookup = { live: [], annulled: [] };
  for (const row of bills.rows) {
    const named = {
      number: row.bill_number,
      status: row.cfdi_cancelled ? reason('rep.bill_with_cancelled_cfdi', { status: row.status }) : row.status,
    };
    if (row.cfdi_cancelled || row.status === 'void' || row.status === 'cancelled') {
      lookup.annulled.push(named);
      continue;
    }
    lookup.live.push({
      ...named,
      doc: {
        documentId: row.id, counterpartyId: row.vendor_id, currencyCode: row.currency_code,
        taxAmount: row.tax_amount, totalAmount: row.total_amount,
      },
    });
  }
  return lookup;
}

/**
 * Un pago ya capturado que sea el mismo hecho económico.
 *
 * Mismo tercero, importe dentro de la tolerancia y fecha dentro de la ventana.
 * Sólo se consideran pagos SIN comprobante ligado: uno que ya tiene el suyo es
 * otro movimiento, y tomarlo produciría precisamente el duplicado que se busca
 * evitar. Se ordena por cercanía de fecha para que, con varios candidatos,
 * gane el más plausible y no el primero que devuelva el índice.
 */
async function buscarPagoExistente(p: {
  tabla: string;
  lado: 'ap' | 'ar';
  entityId: string;
  counterpartyId: string;
  importe: Decimal;
  tolerancia: Decimal;
  fecha: Date;
  ventana: number;
  /** Los documentos que el REP relaciona, ya resueltos a ids del sistema. */
  documentIds: string[];
}): Promise<{ id: string; numero: string } | null> {
  const col = p.lado === 'ap' ? 'vendor_id' : 'customer_id';
  // MNE-001-1330: only a live application counts, and what it put on these
  // documents may be less than the payment: a payment of 2,000.00 a person
  // applied for 1,160.00 is the one a REP of 1,160.00 documents.
  // El candidato tiene que estar APLICADO a alguno de los documentos que el
  // REP relaciona. Tercero, importe y fecha no bastan: dos pagos iguales al
  // mismo proveedor en la misma semana —una renta quincenal, una iguala— se
  // cruzarían, y el gasto equivocado quedaría «con comprobante» mientras el
  // del REP se queda sin pago y con su IVA aparcado. La aplicación es lo que
  // dice de qué hecho económico es el dinero.
  const applied = p.lado === 'ap'
    ? 'payment_applications pa WHERE pa.payment_id = t.id AND pa.unapplied_at IS NULL AND pa.bill_id = ANY($7::uuid[])'
    : 'payment_allocations pa WHERE pa.payment_id = t.id AND pa.unapplied_at IS NULL AND pa.invoice_id = ANY($7::uuid[])';
  const r = await query<{ id: string; numero: string }>(
    `SELECT t.id, t.payment_number AS numero
       FROM ${p.tabla} t
       CROSS JOIN LATERAL (SELECT SUM(pa.amount_applied) AS amount FROM ${applied}) applied
      WHERE t.entity_id = $1
        AND t.${col} = $2
        AND t.cfdi_uuid IS NULL
        AND t.status = 'completed'
        AND t.payment_date BETWEEN $5::date - $6::int AND $5::date + $6::int
        AND applied.amount IS NOT NULL
        AND (ABS(t.payment_amount - $3::numeric) <= $4::numeric OR ABS(applied.amount - $3::numeric) <= $4::numeric)
      ORDER BY ABS(t.payment_amount - $3::numeric) <= $4::numeric DESC, ABS(t.payment_date - $5::date), t.payment_number COLLATE "C"
      LIMIT 1`,
    [
      p.entityId,
      p.counterpartyId,
      p.importe.toFixed(2),
      p.tolerancia.toFixed(2),
      p.fecha,
      p.ventana,
      p.documentIds,
    ]
  );
  return r.rows[0] ?? null;
}

/**
 * MNE-001-1330 (#1529) · The payments of the counterparty with no REP yet, in
 * the window and the currency of the node, that keep on account at least what
 * it states: any of them can be its money. CFF art. 29-A fr. VII b) asks for
 * one receipt per payment, so a second payment would be a second deposit that
 * never happened. A credit of the vendor (`VENDOR_CREDIT_METHOD`) moved no
 * money and is not one; a credit transferred from another customer is, since
 * the deposit it came from is already in the bank.
 */
async function paymentsOnAccount(p: {
  side: 'ap' | 'ar';
  entityId: string;
  counterpartyId: string;
  currency: string;
  amount: Decimal;
  tolerance: Decimal;
  date: Date;
  window: number;
}): Promise<Array<{ number: string; date: string; left: string }>> {
  const [table, party, left] = p.side === 'ap'
    ? ['vendor_payments', 'vendor_id', `(t.payment_amount - COALESCE((SELECT SUM(pa.amount_applied) FROM payment_applications pa
                                          WHERE pa.payment_id = t.id AND pa.unapplied_at IS NULL), 0))`]
    : ['customer_payments', 'customer_id', cashOnAccountSql('t')];
  const r = await query<{ number: string; date: string; left: string }>(
    `SELECT t.payment_number AS number, t.payment_date::text AS date, ${left}::numeric(19,2)::text AS left
       FROM ${table} t
      WHERE t.entity_id = $1
        AND t.${party} = $2
        AND t.cfdi_uuid IS NULL
        AND t.status = 'completed'
        AND t.payment_method <> $8
        AND TRIM(t.currency_code) = $7
        AND t.payment_date BETWEEN $5::date - $6::int AND $5::date + $6::int
        AND ${left} > 0 AND ${left} >= $3::numeric - $4::numeric
      ORDER BY ABS(t.payment_date - $5::date), t.payment_number COLLATE "C"`,
    [p.entityId, p.counterpartyId, p.amount.toFixed(2), p.tolerance.toFixed(2), p.date, p.window, p.currency.trim(), VENDOR_CREDIT_METHOD]
  );
  return r.rows;
}
