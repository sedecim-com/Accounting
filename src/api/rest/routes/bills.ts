import { Router, Response } from 'express';
import { withCashFindingMessage } from '../../../i18n/cash-finding-text.js';
import { z } from 'zod';
import { boundedString, uuidString } from '../../../utils/zod-compat.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { responseLanguage } from '../middleware/locale.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import { NotFoundError, NotImplementedError, textIn } from '../../../utils/errors.js';
import { VENDOR_PAYMENT_METHODS } from '../../../services/payments/payment-method.js';
import { recordVendorPayment } from '../../../services/payments/payment-service.js';
import { attestEntryAsync } from '../../../services/accounting/index.js';
import {
  listBills,
  getBillById,
  createBill,
  approveBill,
} from '../../../services/ap/bill-service.js';
import { VAT_REGIMES } from '../../../services/fiscal/vat-regime.js';
import type { BillRate } from '../../../services/ap/bill-exchange-rate.js';
import type { DuplicateVendorInvoice } from '../../../services/ap/vendor-invoice-guard.js';
import type { PaginationMeta } from '../../../types/index.js';
import { declararRiesgoRuta } from '../risk.js';
import {
  arregloAcotado,
  MAX_APLICACIONES_POR_PAGO,
  MAX_RENGLONES_POR_DOCUMENTO,
} from '../topes.js';

// ============================================================
// /v1/bills — HTTP surface over the vendor-bill service.
// Capture, retrieval and approval live in services/ap/
// bill-service.ts so the CLI and the agent reach the same
// behaviour; this file is request parsing, permissions and
// response shape.
//
// Payments (POST /payments) now go through services/payments/
// payment-service.ts too, shared with `mnemosine bill pay`. The state
// question the catalog flagged — every payment written as 'completed',
// leaving four of the CHECK's states unreachable — is answered there and
// on purpose: recording a payment means the money already left the bank,
// and the other four belong to a scheduler that does not exist.
// ============================================================

const router = Router();

// ─── Schemas ───
const numericLike = z.union([z.string(), z.number()]);
const billLineSchema = z.object({
  account_id: uuidString(),
  item_id: uuidString().nullable().optional(),
  // CONTRACT (MNE-001-1213): the id of the line of another bill whose goods this cost
  // belongs to (freight, duties). Approval adds it to their receipt and makes none; 422
  // when that line has no receipt standing, or with item_id.
  landed_bill_line_id: uuidString().nullable().optional(),
  description: z.string().nullable().optional(),
  quantity: numericLike.optional(),
  unit_price: numericLike,
  tax_amount: numericLike.optional(),
  cost_center_id: uuidString().nullable().optional(),
  project_id: uuidString().nullable().optional(),
  // CONTRACT (#1511): the line's VAT regime. Absent on a line with no tax, the
  // line is stored 'unstated' and the DIOT asks diot_untaxed_line_without_regime.
  vat_regime: z.enum(VAT_REGIMES).nullable().optional(),
}).passthrough();

const createBillSchema = z.object({
  entity_id: uuidString(),
  vendor_id: uuidString(),
  vendor_invoice_number: z.string().optional(),
  bill_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  currency_code: boundedString({ length: 3 }).optional(),
  // CONTRACT (MNE-001-1323): the books' currency per unit of the bill's. Absent on a bill in
  // another currency, the rate published for its date is stored; with neither, 422.
  exchange_rate: numericLike.optional(),
  // El porqué del número, en topes.ts.
  lines: arregloAcotado(billLineSchema, {
    tope: MAX_RENGLONES_POR_DOCUMENTO,
    refusal: 'error.VALIDATION_ERROR.cap.bill_lines',
    minimo: 1,
  }),
  terms: z.string().optional(),
  description: z.string().optional(),
  attachments: z.array(z.unknown()).optional(),
});

const vendorPaymentSchema = z.object({
  entity_id: uuidString(),
  vendor_id: uuidString(),
  payment_amount: numericLike,
  // CONTRACT (MNE-001-1333): how the money moved is stated, as one of these methods,
  // because the VAT of a check waits until it is cashed.
  payment_method: z.enum(VENDOR_PAYMENT_METHODS),
  payment_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  bank_account_id: uuidString().optional(),
  // CONTRACT (MNE-001-1151): what the bank moved, in the books' currency, for a
  // foreign-currency payment through an account kept in it, under
  // fx_payment_through_other_currency_account = bank_amount: `payment create
  // --bank-amount`, with its refusals, raised by the same service.
  bank_amount: numericLike.optional(),
  // Ruta IRREVERSIBLE: cada aplicación mueve `amount_due` y entra en la
  // póliza que se postea, dentro de la transacción del pago.
  applications: arregloAcotado(
    z.object({
      bill_id: uuidString(),
      amount_applied: numericLike,
      discount_amount: numericLike.optional(),
    }),
    {
      tope: MAX_APLICACIONES_POR_PAGO,
      refusal: 'error.VALIDATION_ERROR.cap.bill_payment_applications',
    }
  ).optional(),
  memo: z.string().optional(),
});

const meta = (req: Request) => ({
  request_id: req.headers['x-request-id'],
  timestamp: new Date().toISOString(),
  version: 'v1',
});

// GET /v1/bills
router.get('/', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const {
    entity_id, vendor_id, status,
    start_date, end_date,
    page = '1', per_page = '50',
  } = req.query;

  const entityId = (entity_id as string) || req.entityId!;
  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(100, Math.max(1, parseInt(per_page as string, 10)));

  const { rows, total } = await listBills(entityId, {
    vendorId: vendor_id as string | undefined,
    status: status as string | undefined,
    startDate: start_date as string | undefined,
    endDate: end_date as string | undefined,
    limit: perPage,
    offset: (pageNum - 1) * perPage,
  });

  const pagination: PaginationMeta = {
    page: pageNum, per_page: perPage,
    total_pages: Math.ceil(total / perPage),
    total_count: total,
    next_cursor: null, prev_cursor: null,
  };

  res.json({ data: rows, pagination, meta: meta(req) });
}));

// GET /v1/bills/:id
// CONTRACT (MNE-001-283): a bill of the active entity; any other id is a 404.
router.get('/:id', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const bill = await getBillById(req.entityId!, req.params.id, { includeLines: true });
  if (!bill) throw new NotFoundError('Bill', req.params.id);

  res.json({ data: bill, meta: meta(req) });
}));

// POST /v1/bills
// CONTRACT (MNE-001-1180): without `currency_code` (absent or blank) the bill is
// created in the entity's functional currency; it used to be USD. The rule lives
// in createBill; `bill create` still passes the vendor's currency.
router.post('/', declararRiesgoRuta({ riesgo: 'escritura', escribe: "bills, bill_lines; with no currency_code, in the entity's functional currency" }), requirePermission('bills:create'), requireEntityAccess, validateBody(createBillSchema), asyncHandler(async (req: Request, res: Response) => {
  // CONTRACT (MNE-001-953): an invoice number a live bill of the vendor carries answers 409 under
  // `duplicate_vendor_bill = refuse`; under `warn` it is created and meta names those bills.
  // CONTRACT (MNE-001-1323): meta.exchange_rate {rate, origin, date} on a bill in another currency.
  let duplicateInvoice: DuplicateVendorInvoice | null = null;
  let exchangeRate: BillRate | null = null;
  const bill = await createBill({ ...req.body, created_by: req.user!.user_id }, {
    onDuplicateVendorInvoice: (d) => { duplicateInvoice = d; },
    onExchangeRate: (r) => { exchangeRate = r; },
  });

  res.status(201).json({ data: bill, meta: { ...meta(req), ...(duplicateInvoice ? { duplicate_vendor_invoice: duplicateInvoice } : {}), ...(exchangeRate ? { exchange_rate: exchangeRate } : {}) } });
}));

// POST /v1/bills/:id/approve
router.post('/:id/approve', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'bills.status + journal_entries: reconoce el pasivo y el IVA acreditable' }), requirePermission('bills:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // Approval recognizes the liability: CR AP / DR expense + creditable IVA,
  // atomically with the status change (idempotent behind journal_entry_id).
  //
  // BOTH defenses, not one (TEN-11, #235). `requireEntityAccess` validates the
  // entity the request DECLARES against the token; handing that entity to
  // `approveBill` is what scopes the UPDATE. Without the second, this route
  // approved the sibling company's bill and posted into its ledger — the POST
  // one line above mounted the guard, and this one did not.
  const { bill, attestation, deductibilityFindings, duplicateInvoice, exchangeRate } = await approveBill(req.params.id, req.user!.user_id, {
    entityId: req.entityId!,
  });
  if (attestation && req.tenantId) {
    attestEntryAsync(req.tenantId, attestation.entityId, attestation.entryId);
  }

  // CONTRACT: the bill stays the data; the LISR 27-III signal rides in meta
  // (MNE-001-345). Each finding's `message` is rendered in the response's
  // negotiated language, never the server's; messageKey and messageParams are
  // its identity (catalog-info.yaml, #654).
  res.json({
    data: bill,
    meta: {
      ...meta(req),
      deductibility_findings: deductibilityFindings.map((f) => withCashFindingMessage(f, responseLanguage(res))),
      ...(duplicateInvoice ? { duplicate_vendor_invoice: duplicateInvoice } : {}),
      // CONTRACT (MNE-001-1323): the rate approval gave a draft that had none.
      ...(exchangeRate ? { exchange_rate: exchangeRate } : {}),
    },
  });
}));

// POST /v1/bills/:id/schedule-payment — WITHDRAWN
//
// This answered 200 with {scheduled_date, payment_method, payment_amount,
// bank_account_id} and appended a line to bills.memo. That was the entire
// act. No row in scheduled_payments (that table has never been written to),
// no queued job, no instruction to any bank — and the bill's amount_due was
// untouched, so a vendor "scheduled" for the 15th was simply unpaid on the
// 15th, with a sentence in a memo field to show for it.
//
// There is no payment scheduler in mnemosine to route this to. Until one
// exists that actually holds and releases a payment, the endpoint says so.
router.post('/:id/schedule-payment', declararRiesgoRuta({ riesgo: 'externo', escribe: 'nada: hoy 501. El acto que nombra es instruir a un banco.' }), requirePermission('bills:create'), asyncHandler(async () => {
  throw new NotImplementedError(
    'mnemosine does not schedule payments: it has no payment scheduler and no connection to your ' +
      'bank, so nothing would be released on the date you give. Pay the bill in your bank, then ' +
      'record it with POST /v1/bills/payments (passing discount_amount if you took an early-payment ' +
      'discount) — that is the call that moves amount_due and posts to the ledger.'
  );
}));

// POST /v1/payments/vendors
// requireEntityAccess: el entity_id viene del CUERPO y nadie comprobaba
// que fuera una entidad del usuario. Con el UUID de una entidad hermana
// se fabricaba un pago a proveedor en sus libros.
router.post('/payments', declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'vendor_payments + payment_allocations + bills.amount_due + journal_entries' }), requirePermission('bills:create'), requireEntityAccess, validateBody(vendorPaymentSchema), asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, vendor_id, payment_amount, payment_method, payment_date, bank_account_id, bank_amount, applications, memo } = req.body;

  // Una sola implementación, compartida con `mnemosine bill pay` y con el
  // agente. Antes vivía aquí dentro y la terminal no podía alcanzarla, lo
  // que importaba porque el pago es lo que LIBERA el IVA aparcado de un
  // CFDI a crédito: quien operaba por terminal nunca lo acreditaba.
  const result = await recordVendorPayment(
    {
      entityId: entity_id,
      counterpartyId: vendor_id,
      paymentAmount: String(payment_amount),
      paymentDate: payment_date,
      paymentMethod: payment_method,
      bankAccountId: bank_account_id || null,
      ...(bank_amount === undefined ? {} : { bankAmount: String(bank_amount) }),
      memo: memo || null,
      applications: (applications ?? []).map((a: { bill_id: string; amount_applied: string | number; discount_amount?: string | number }) => ({
        documentId: a.bill_id,
        amountApplied: String(a.amount_applied),
        discountAmount: a.discount_amount !== undefined ? String(a.discount_amount) : undefined,
      })),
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
      // CONTRACT: each finding's `message` is rendered in the response's
      // negotiated language, never the server's; messageKey and messageParams
      // (noteKey and noteParams when present) are its identity (catalog-info.yaml, #654).
      deductibility_findings: (result.deductibilityFindings ?? []).map((f) => withCashFindingMessage(f, responseLanguage(res))),
    },
    meta: { request_id: req.headers['x-request-id'], timestamp: new Date().toISOString(), version: 'v1' },
  });
}));

export default router;
