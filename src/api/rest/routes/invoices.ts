import { Router, Response, type RequestHandler } from 'express';
import { z } from 'zod';
import { boundedString, emailString, uuidString } from '../../../utils/zod-compat.js';
import { schemaMessage } from '../../../utils/zod-client-errors.js';
import { query, withTransaction } from '../../../database/connection.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import {
  AppError, ConflictError, NotFoundError, RequestValidationError, ValidationError, NotImplementedError,
  textIn, type ErrorMessageKey,
} from '../../../utils/errors.js';
import { t } from '../../../i18n/index.js';
import { answerUnrequestedIn, responseLanguage } from '../middleware/locale.js';
import { logger } from '../../../utils/logger.js';
import { safeErrorLog } from '../../../utils/safe-error-log.js';
import { attestEntryAsync } from '../../../services/accounting/index.js';
import { CUSTOMER_PAYMENT_METHODS } from '../../../services/payments/payment-method.js';
import { recordCustomerPayment } from '../../../services/payments/payment-service.js';
import {
  listInvoices,
  getInvoiceById,
  createInvoice,
  issueInvoice,
  voidInvoice,
} from '../../../services/ar/invoice-service.js';
import { PAYMENT_METHODS, pueDueAfterMonth } from '../../../services/ar/invoice-payment-method.js';
import { VAT_REGIMES } from '../../../services/fiscal/vat-regime.js';
import { parkStampedVat, rehearseParking, vatToPark } from '../../../services/ar/invoice-stamp-vat.js';
import { holdInvoiceToStamp, methodToStamp, requireIssuedAndPosted } from '../../../services/ar/invoice-stamp.js';
import { buildInvoiceCfdi } from '../../../services/sat/cfdi40/income-cfdi-service.js';
import { estadoParaPersistir } from '../../../services/integrations/mexico/pac/simulacion.js';
import { cfdiIsFreeToStamp, FREE_TO_STAMP } from '../../../services/integrations/mexico/pac/stamp-once.js';
import type { Invoice } from '../../../types/index.js';
import { declararRiesgoRuta } from '../risk.js';
import { arregloAcotado, MAX_RENGLONES_POR_DOCUMENTO } from '../topes.js';

// ============================================================
// /v1/invoices — HTTP surface over the AR invoice service.
// Listing, reading, creating, issuing and voiding live in
// services/ar/invoice-service.ts so the CLI and the agent reach the
// same behaviour. What stays here is request parsing, permissions,
// response shape — plus the payment and CFDI endpoints, which belong
// to the cash-application and fiscal families and are untouched.
// ============================================================

const router = Router();

// ─── Schemas ───
const numericLike = z.union([z.string(), z.number()]);
const invoiceLineSchema = z.object({
  item_id: uuidString().nullable().optional(),
  // CONTRACT (MNE-001-1210): the lot sold, by its number, when `item_id` is costed by specific
  // identification. Such a line without it, or `lot` on any other line, answers 422.
  lot: numericLike.nullable().optional(),
  description: z.string().optional(),
  quantity: numericLike.optional(),
  unit_price: numericLike,
  revenue_account_id: uuidString(),
  tax_code: z.string().nullable().optional(),
  tax_rate: numericLike.nullable().optional(),
  cost_center_id: uuidString().nullable().optional(),
  project_id: uuidString().nullable().optional(),
  cfdi_product_code: z.string().nullable().optional(),
  cfdi_unit_code: z.string().nullable().optional(),
  // CONTRACT (MNE-001-1305): the line's VAT regime. An entity with Mexican books needs it, or a `tax_rate`
  // in force on the invoice's date, on every line: without either, or with another rate, 422.
  vat_regime: z.enum(VAT_REGIMES).nullable().optional(),
}).passthrough();

const createInvoiceSchema = z.object({
  entity_id: uuidString(),
  customer_id: uuidString(),
  invoice_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  currency_code: boundedString({ length: 3 }).optional(),
  // CONTRACT (MNE-001-1334): c_MetodoPago of the sale. An entity with Mexican books must state it (422
  // without it); any other must not. The credit days do not say it, so nothing is deduced from them.
  cfdi_metodo_pago: z.enum(PAYMENT_METHODS).nullable().optional(),
  // Un renglón = un INSERT dentro de la transacción que crea la factura.
  // El porqué del número, en topes.ts.
  lines: arregloAcotado(invoiceLineSchema, {
    tope: MAX_RENGLONES_POR_DOCUMENTO,
    refusal: 'error.VALIDATION_ERROR.cap.invoice_lines',
    minimo: 1,
    mensajeMinimo: schemaMessage('error.VALIDATION_ERROR.schema.invoice_min_lines'),
  }),
  terms: z.string().optional(),
  memo: z.string().optional(),
  po_number: z.string().optional(),
});

// `to` is the whole of this endpoint's interest in email: it is stored on
// invoices.sent_to as the declared recipient. Nothing is transmitted -- see the
// note on POST /:id/send -- so cc, subject and message are deliberately absent.
// They used to be validated and then dropped on the floor, which is a promise
// of delivery the route has never been able to keep. z.object() strips unknown
// keys rather than rejecting them, so a client still sending them gets a 200,
// not a 422.
// cc / subject / message se retiraron: se validaban y se tiraban. No hay
// transporte de correo en el árbol (sendgrid-adapter.ts fabrica un messageId
// sin abrir conexión), así que cablearlos habría reportado una entrega que no
// ocurre. z.object() descarta claves desconocidas: un cliente que siga
// mandándolos recibe 200, no 422.
const sendInvoiceSchema = z.object({
  to: emailString().optional(),
});

const recordPaymentSchema = z.object({
  payment_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  // CONTRACT (MNE-001-1333): how the money moved, always stated and one of the
  // methods; a cheque's VAT waits until it is cashed (LIVA art. 1o.-B).
  payment_method: z.enum(CUSTOMER_PAYMENT_METHODS),
  bank_account_id: uuidString().optional(),
  payment_amount: numericLike,
  reference_number: z.string().optional(),
  // CONTRACT (MNE-001-634): the payer's side of the Anexo 24 payment node, the
  // four options of `receipt record` (#611). No rule here: recordCustomerPayment
  // refuses them by its own keys, as it does for the CLI.
  check_number: z.string().optional(),
  payer_bank: z.string().optional(),
  payer_account: z.string().optional(),
  payer_foreign_bank: z.string().optional(),
  // CONTRACT (MNE-001-634): an unknown key is refused naming it, not dropped:
  // a misspelled trace field used to answer 201 with the receipt untraced.
}).strict();

/**
 * CONTRACT (MNE-001-1187): the three fields this body published and the route
 * never read, each with the key that says what to send instead. They answered
 * 201 and were dropped. Refused rather than read as synonyms: `payment_amount`
 * is required, so `amount` beside it would be a second figure for the same
 * money, and a receipt stores no note. Asked before the schema, whose own
 * refusal of an unknown key cannot name the field that is read.
 */
const FIELDS_NOT_READ: ReadonlyArray<readonly [string, ErrorMessageKey]> = [
  ['amount', { key: 'error.VALIDATION_ERROR.invoice_payment.not_read', params: { field: 'amount', read: 'payment_amount' } }],
  ['reference', { key: 'error.VALIDATION_ERROR.invoice_payment.not_read', params: { field: 'reference', read: 'reference_number' } }],
  ['notes', { key: 'error.VALIDATION_ERROR.invoice_payment.not_read.notes' }],
];
const refuseFieldsNotRead: RequestHandler = (req, res, next) => {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null) return next();
  const sent = FIELDS_NOT_READ.filter(([field]) => Object.hasOwn(body, field));
  if (sent.length === 0) return next();
  answerUnrequestedIn(res, 'en');
  next(new RequestValidationError({ kind: 'body' },
    sent.map(([path, key]) => ({ path, message: t(key.key, key.params ?? {}, 'en'), key }))));
};

// Required, not optional: a void with no stated reason is the audit-trail gap.
// Enforcing it is an observable API change -- a body-less POST that used to
// succeed now gets 422 VALIDATION_ERROR from validateBody.
const voidInvoiceSchema = z.object({
  reason: boundedString({ min: 1 }, { min: schemaMessage('error.VALIDATION_ERROR.schema.void_reason_required') }),
});

const meta = (req: Request) => ({
  request_id: req.headers['x-request-id'],
  timestamp: new Date().toISOString(),
  version: 'v1',
});

// GET /v1/invoices
router.get('/', requirePermission('invoices:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const {
    entity_id, customer_id, status,
    start_date, end_date, search,
    page = '1', per_page = '50',
  } = req.query;

  const entityId = (entity_id as string) || req.entityId!;
  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(100, Math.max(1, parseInt(per_page as string, 10)));

  const { rows, total } = await listInvoices(entityId, {
    customerId: customer_id as string | undefined,
    statuses: status ? [status as string] : undefined,
    since: start_date as string | undefined,
    until: end_date as string | undefined,
    search: search as string | undefined,
    limit: perPage,
    offset: (pageNum - 1) * perPage,
  });

  res.json({
    data: rows,
    pagination: {
      page: pageNum, per_page: perPage,
      total_pages: Math.ceil(total / perPage),
      total_count: total, next_cursor: null, prev_cursor: null,
    },
    meta: meta(req),
  });
}));

// GET /v1/invoices/:id
// CONTRACT (MNE-001-283): an invoice of the active entity; any other id is a 404.
router.get('/:id', requirePermission('invoices:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const invoice = await getInvoiceById(req.entityId!, req.params.id, { includeLines: true });
  if (!invoice) throw new NotFoundError('Invoice', req.params.id);
  res.json({ data: invoice, meta: meta(req) });
}));

// POST /v1/invoices
// CONTRACT (MNE-001-1166): without `currency_code` (absent, null or blank) the
// draft takes its customer's currency and, if the customer keeps none, the
// entity's functional currency. The rule lives in createInvoice, the same one
// `invoice create` reaches; the route passes the body as sent.
// CONTRACT (MNE-001-1334): a PUE due after the last day of its month is created
// and `meta.pue_due_after_month` says so, with the rule that asks to collect it
// by then.
router.post('/', declararRiesgoRuta({ riesgo: 'escritura', escribe: "invoices + invoice_lines (draft); with no currency_code, in the customer's currency, or the entity's if the customer keeps none" }), requirePermission('invoices:create'), requireEntityAccess, validateBody(createInvoiceSchema), asyncHandler(async (req: Request, res: Response) => {
  const invoice = await createInvoice({ ...req.body, created_by: req.user!.user_id });
  const late = pueDueAfterMonth(invoice);
  if (late) res.vary('Accept-Language');
  res.status(201).json({
    data: invoice,
    meta: {
      ...meta(req),
      ...(late ? { pue_due_after_month: {
        due_date: late.dueDate, last_day: late.lastDay, rule: late.rule,
        message: t('ar.invoice.pue_due_after_month', { ...late }, responseLanguage(res)),
      } } : {}),
    },
  });
}));

// POST /v1/invoices/:id/send
// Sending is this endpoint's idea of issuance: the AR/revenue entry posts
// here, atomically with the delivery fields. `issueInvoice` owns both halves
// now — `markSent` is what separates delivering from merely issuing, and the
// CLI's `invoice issue` passes it as false.
// CONTRACT (MNE-001-1207): on an entity with inventory items, a line carrying
// `item_id` also posts its cost of sales (an `invoice_cost` entry) in the same
// transaction; an `item_id` that is no item of the entity answers 422 and
// nothing is issued. The response body is unchanged.
// `irreversible` y no `externo`: el nombre dice enviar, pero lo que hace es
// EMITIR —la poliza de ingreso postea aqui— y marcar. No sale nada de la casa.
router.post('/:id/send', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'journal_entries de ingreso y CxC POSTEADOS + invoices.status; NO transmite correo' }), requirePermission('invoices:send'), requireEntityAccess, validateBody(sendInvoiceSchema), asyncHandler(async (req: Request, res: Response) => {
  const { to } = req.body;

  const { attest } = await issueInvoice(req.params.id, req.user!.user_id, {
    entityId: req.entityId!,
    markSent: true,
    sentTo: to,
  });
  if (attest && req.tenantId) attestEntryAsync(req.tenantId, attest.entityId, attest.entryId);

  // Este endpoint MARCA, no envía: no hay integración de correo, y responder
  // `sent: true` con un TODO encima era reportar el éxito de un acto que no
  // ocurre — la clase exacta que CLI-5 purgó, en una variante que el criterio
  // de honestidad no veía porque su regex no reconocía «email service». La
  // marca es registro legítimo (el usuario envió la factura por su propio
  // correo); la respuesta ahora dice eso y nada más.
  // The note follows the negotiated language, so a cache keys on it.
  res.vary('Accept-Language');
  res.json({
    data: {
      marked_sent: true,
      sent_to: to,
      transmitted: false,
      note: t('api.invoices.send_note', {}, responseLanguage(res)),
    },
    meta: meta(req),
  });
}));

// POST /v1/invoices/:id/payments
router.post('/:id/payments', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'customer_payments + payment_allocations + invoices.amount_due + journal_entries' }), requirePermission('invoices:create'), requireEntityAccess, refuseFieldsNotRead, validateBody(recordPaymentSchema), asyncHandler(async (req: Request, res: Response) => {
  const {
    payment_date, payment_amount, payment_method, reference_number, bank_account_id,
    check_number, payer_bank, payer_account, payer_foreign_bank,
  } = req.body;

  // Una sola implementación, compartida con `mnemosine invoice collect`.
  // El servicio lee la factura ACOTADA POR ENTIDAD: antes esta ruta hacía
  // `SELECT * FROM invoices WHERE id = $1` sin filtro, así que conocer un
  // UUID bastaba para aplicar un cobro —y su asiento— a la factura de otra
  // entidad.
  const result = await recordCustomerPayment(
    {
      entityId: req.entityId!,
      paymentAmount: String(payment_amount),
      paymentDate: payment_date,
      paymentMethod: payment_method,
      referenceNumber: reference_number || null,
      bankAccountId: bank_account_id || null,
      checkNumber: check_number ?? null,
      payerAccount: payer_account ?? null,
      payerBankCode: payer_bank ?? null,
      payerForeignBank: payer_foreign_bank ?? null,
      applications: [{ documentId: req.params.id, amountApplied: String(payment_amount) }],
    },
    req.user!.user_id
  );

  if (result.attestation && req.tenantId) {
    attestEntryAsync(req.tenantId, result.attestation.entityId, result.attestation.entryId);
  }

  res.status(201).json({
    data: {
      recorded: true,
      payment_number: result.paymentNumber,
      journal_entry_id: result.journalEntry?.id ?? null,
      applied: result.documentos,
      // CONTRACT (MNE-001-1332): our account the money moved, null when the
      // entity has none registered, which a warning says in the reader's language.
      bank_account_id: result.bankAccount?.id ?? null,
      warnings: (result.warnings ?? []).map((w) => textIn(w, responseLanguage(res))),
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/invoices/:id/void
// NIF B-1: the invoice's GL entry is annulled by a linked reversal, in the
// same transaction as the status change. The guards are voidInvoice's, the
// same `invoice void` meets (decision review #1513): 409 by key while the
// CFDI is not recorded cancelled or cash is applied. This route opted out of
// them until 15 Dec 2026 and reversed income a CFDI in force still supported.
//
// CONTRACT (MNE-001-1208, compatible): an invoice whose lines sold an inventory
// item also has its cost entry reversed, in the same transaction, and answers 409
// when a credit note already brought back units of it. The body does not change.
//
// The reason IS required, and is not cosmetic: voidInvoice persists it in the
// reversal's description, in the original entry's notes and in the audit
// record, so it is the only account of WHY revenue was annulled. Same rule as
// POST /v1/journal-entries/:id/void.
router.post('/:id/void', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'invoices.status + una poliza de reversa (y la de su costo de ventas, con inventory_movements, y la de su iva_reclass)' }), requirePermission('invoices:void'), requireEntityAccess, validateBody(voidInvoiceSchema), asyncHandler(async (req: Request, res: Response) => {
  const { reason } = req.body as { reason: string };
  const { invoice, attest } = await voidInvoice(req.params.id, req.user!.user_id, {
    entityId: req.entityId!,
    reason,
  });
  if (attest && req.tenantId) attestEntryAsync(req.tenantId, attest.entityId, attest.entryId);

  res.json({ data: invoice, meta: meta(req) });
}));

/** What the PAC answered, kept outside the transaction that writes it down. */
interface IssuedCfdi {
  cfdi?: { uuid: string; provider: string };
}

/**
 * The PAC issued a CFDI and the invoice does not carry its UUID: the write
 * failed, or the transaction was lost while the PAC worked. The UUID is said
 * here, in the answer and in the log, because nothing else remembers it.
 */
function stampNotRecorded(invoiceId: string, cfdi: { uuid: string; provider: string }, cause: unknown): AppError {
  logger.error('invoice_cfdi_stamped_not_recorded', {
    invoiceId,
    cfdiUuid: cfdi.uuid,
    provider: cfdi.provider,
    error: cause instanceof Error ? safeErrorLog(cause).message : 'the write of the UUID touched no row',
  });
  return new AppError(500, 'INVOICE_CFDI_NOT_RECORDED', {
    key: 'ar.invoice.cfdi.stamped_not_recorded',
    params: { id: invoiceId, uuid: cfdi.uuid, provider: cfdi.provider },
  });
}

// POST /v1/invoices/:id/cfdi/stamp (Mexico)
router.post('/:id/cfdi/stamp', declararRiesgoRuta({ riesgo: 'externo', escribe: 'invoices.cfdi_uuid/cfdi_status/cfdi_metodo_pago; TIMBRA ante un PAC; journal_entries (an invoice with no method: its VAT, 2120 to 2125)' }), requirePermission('invoices:create'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { pacRouter } = await import('../../../services/integrations/mexico/pac/pac-router.js');
  const invoiceId = req.params.id;
  const entityId = req.entityId!;

  // ONE TRANSACTION, AND THE INVOICE'S ROW HELD FROM THE READ TO THE WRITE
  // (MNE-001-763, #696; the rule of MNE-001-736). Two stamps of one invoice at
  // once both read it unstamped and both reached the PAC, and a second stamp
  // overwrote the folio of the first. The lock is released by the COMMIT, or by
  // Postgres if the process dies, so no marker is left that someone has to
  // clear; the price is one pooled connection and one row for as long as the
  // PAC takes. The other stamp waits for it, bounded by the pool's
  // `lock_timeout`, and then reads the row as the first one left it.
  const issued: IssuedCfdi = {};
  const stamped = await withTransaction(async (tx) => {
    // LA FRONTERA VA AQUÍ, Y NO MÁS ABAJO (TEN-10).
    //
    // A partir de `pacRouter.stamp` el comprobante EXISTE ante el SAT y ya no hay
    // 404 que lo deshaga: si el alcance se comprobara después, el acto externo e
    // irreversible ya habría ocurrido sobre la factura de la sociedad hermana.
    // RLS no lo tapa —acota por INQUILINO, y las dos sociedades son del mismo
    // despacho—, que es exactamente el eje que `scope.ts` existe para defender.
    // The predicate is the one `requireByIdInScope` writes for an entity scope.
    //
    // Cero filas significa a la vez «no existe» y «no es tuya», y las dos salen
    // por el mismo 404 con el mismo cuerpo: distinguirlas reabriría por prosa el
    // oráculo que el SQL acaba de cerrar.
    const factura = await holdInvoiceToStamp(tx, entityId, invoiceId).catch((error: unknown) => {
      // 55P03 lock_not_available: `lock_timeout` ran out while another stamp, or
      // another writer of the invoice, held the row. This attempt sent nothing.
      if ((error as { code?: string }).code === '55P03') {
        throw new ConflictError({ key: 'ar.invoice.cfdi.stamp_in_progress', params: { id: invoiceId } });
      }
      throw error;
    });
    if (!factura) throw new NotFoundError('Invoice', invoiceId);

    // THE INVOICE'S OWN CFDI, READ UNDER THE LOCK ABOVE, before anything is
    // built or sent. A stamp that waited for another one reads the row as that
    // one left it.
    if (!cfdiIsFreeToStamp(factura.cfdi_status)) {
      throw new ConflictError({
        key: 'ar.invoice.cfdi.already_stamped',
        params: {
          id: invoiceId,
          uuid: factura.cfdi_uuid ?? '-',
          status: factura.cfdi_status ?? '-',
          stamped_at: factura.stamped_at?.toISOString() ?? '-',
        },
      });
    }
    // CONTRACT: MNE-001-1335 · a draft, a void invoice and one with no entry of its own answer 409.
    requireIssuedAndPosted(factura);

    // An invoice posted as PUE whose CFDI will say PPD owes its VAT when it is
    // collected (MNE-001-501): what the stamp has to move is settled, and
    // rehearsed, while a refusal still leaves no CFDI behind.
    const vat = await vatToPark(tx, { tenantId: req.user!.tenant_id, entityId }, factura, methodToStamp(factura));
    if (vat) await rehearseParking(tx, vat, req.user!.user_id);

    // The whole CFDI 4.0 ingreso (Emisor, Receptor, Conceptos, Impuestos), valid
    // against the SAT's XSD. It carries no Sello yet: sealing is MNE-001-296, and
    // until then a PAC that requires a sealed document rejects it. Read on the
    // held client: a second connection per stamp would let a burst of stamps
    // starve the pool, each holding one and waiting for another.
    const { xml, paymentMethod } = await buildInvoiceCfdi(factura.id, entityId, undefined, tx);

    // Stamp via multi-PAC router with automatic failover.
    //
    // The transaction is open and idle while the PAC works. `pg` hands the loss
    // of a connection somebody holds to its `error` event, and with nobody
    // listening Node ends the process: the listener is what lets the write below
    // fail and say which UUID it could not record. A lost connection keeps it,
    // because the driver reports the loss twice and is then dropped by the pool.
    //
    // It stays until the write has settled, not only while the PAC works: a
    // close the server sent during the PAC call can be read after the call
    // returned, and the driver then reports it on the write's turn (the
    // `error` event follows the failed query in the same tick).
    let lost = false;
    const connectionLost = (): void => {
      lost = true;
    };
    tx.on('error', connectionLost);
    try {
      const result = await pacRouter.stamp(xml, { tenantId: req.user!.tenant_id, userId: req.user!.user_id });
      issued.cfdi = { uuid: result.uuid, provider: result.provider_used };

      // Un folio fabricado por un adaptador simulado NUNCA se guarda como
      // 'stamped': quedaría indistinguible de uno emitido por el SAT.
      const { cfdi_status, nota } = estadoParaPersistir(result);

      // The write names its invoice by the scope and by the state it was read in.
      // The lock makes any other count unreachable; it is checked all the same,
      // because a UUID that is not written down is a CFDI nobody can cancel.
      const written = await tx.query(
        `UPDATE invoices SET
          cfdi_uuid = $1, cfdi_status = $2,
          pac_provider = $3, stamped_at = NOW(),
          cfdi_metodo_pago = COALESCE($8, cfdi_metodo_pago),
          memo = CASE WHEN $4::text IS NULL THEN memo
                      ELSE COALESCE(memo, '') || E'\n' || $4::text END
         WHERE id = $5 AND entity_id = $6
           AND (cfdi_status IS NULL OR cfdi_status = ANY($7::text[]))`,
        [result.uuid, cfdi_status, result.provider_used, nota, invoiceId, entityId, FREE_TO_STAMP,
          // A simulated folio is no CFDI: it states no method and moves no VAT.
          cfdi_status === 'stamped' ? paymentMethod : null]
      );
      if (written.rowCount !== 1) throw stampNotRecorded(invoiceId, issued.cfdi, undefined);
      const parked = vat && cfdi_status === 'stamped' ? await parkStampedVat(tx, vat, req.user!.user_id) : null;
      return { result, cfdi_status, nota, parked };
    } finally {
      if (!lost) tx.off('error', connectionLost);
    }
  }).catch((error: unknown) => {
    // Nothing reached the PAC, or the refusal is already the one above.
    if (!issued.cfdi || (error instanceof AppError && error.code === 'INVOICE_CFDI_NOT_RECORDED')) throw error;
    throw stampNotRecorded(invoiceId, issued.cfdi, error);
  });
  const { result, cfdi_status, nota, parked } = stamped;
  if (parked) attestEntryAsync(req.user!.tenant_id, entityId, parked.id);

  res.json({
    data: {
      cfdi_uuid: result.uuid,
      cfdi_status,
      simulado: result.simulado,
      aviso: nota,
      provider_used: result.provider_used,
      fecha_timbrado: result.fecha_timbrado,
      no_certificado_sat: result.no_certificado_sat,
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

// POST /v1/invoices/:id/cfdi/cancel (Mexico)
router.post('/:id/cfdi/cancel', declararRiesgoRuta({ riesgo: 'externo', escribe: 'cancela el CFDI ante el PAC y el SAT' }), requirePermission('invoices:void'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { cancellation_reason, replacement_uuid } = req.body;

  if (!cancellation_reason) {
    throw new ValidationError('cancellation_reason is required');
  }

  // ACOTADA AUNQUE HOY NO CANCELE (TEN-10).
  //
  // Esta ruta termina en un 501 incondicional —cancelar de verdad son cuatro
  // cosas que todavía no existen— así que lo que se cerraba aquí no era una
  // cancelación ajena: era un ORÁCULO DE EXISTENCIA. Con el UUID de la
  // sociedad hermana, un 501 contestaba «esa factura existe y está timbrada» y
  // un 404 que no, y eso ya es información de otra entidad. El SELECT se acota
  // por lo mismo que los demás, y por si el 501 se retira algún día: la
  // frontera no puede depender de que la ruta siga sin implementarse.
  const invoiceResult = await query<Invoice>(
    'SELECT * FROM invoices WHERE id = $1 AND entity_id = $2 AND cfdi_status = \'stamped\'',
    [req.params.id, req.entityId!]
  );

  if (invoiceResult.rows.length === 0) {
    throw new NotFoundError('Stamped Invoice', req.params.id);
  }

  // SAT cancellation reason codes:
  // 01 - Invoice issued with errors, with a related replacement
  // 02 - Invoice issued with errors, no related replacement
  // 03 - The transaction did not take place
  // 04 - Nominative transaction related in the global invoice
  const validReasons = ['01', '02', '03', '04'];
  if (!validReasons.includes(cancellation_reason)) {
    throw new ValidationError(`Invalid cancellation reason. Must be one of: ${validReasons.join(', ')}`);
  }

  if (cancellation_reason === '01' && !replacement_uuid) {
    throw new ValidationError('replacement_uuid is required for reason 01');
  }

  // Cancelar ante el SAT es irreversible y este endpoint NUNCA lo hizo: marcaba
  // la factura como cancelada en la base y devolvía 200. El resultado es la
  // peor forma del defecto que el cerrojo antisimulación existe para impedir —
  // el mayor cree cancelado un CFDI que el SAT sigue considerando vigente, y
  // nadie se entera hasta que llega el requerimiento.
  //
  // Se retira en vez de completarse porque cancelar de verdad son cuatro cosas
  // que no existen todavía: llamar al PAC por pac-router (que ya tiene la
  // guarda), esperar el acuse, archivarlo por bytes, y encadenar la reversa del
  // asiento contable. Media cancelación es peor que ninguna.
  throw new NotImplementedError(
    { key: 'error.NOT_IMPLEMENTED.cfdi_cancellation' },
    { invoice_id: req.params.id, cancellation_reason, replacement_uuid: replacement_uuid ?? null }
  );

  res.json({
    data: {
      cfdi_uuid: invoiceResult.rows[0].cfdi_uuid,
      cfdi_status: 'cancelled',
      cancellation_reason,
      replacement_uuid: replacement_uuid || null,
      cancelled_at: new Date().toISOString(),
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

export default router;
